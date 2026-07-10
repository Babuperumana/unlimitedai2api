import "dotenv/config";
import http from "node:http";
import crypto from "node:crypto";

// --- 1. CONFIGURATION ---
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.API_KEY;
const UPSTREAM_BASE = process.env.UPSTREAM_BASE || "https://app.unlimitedai.chat";
const USER_AGENT = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36";
const DEFAULT_LOCALE = process.env.LOCALE || "en";
const STRIP_IDENTITY = process.env.STRIP_IDENTITY !== "false"; // Default to true

console.log(`🚀 Server starting on port ${PORT}`);

// --- 1b. HELPERS ---
// Send an OpenAI-shaped error response.
function sendError(res: http.ServerResponse, status: number, message: string, type = "invalid_request_error"): void {
    if (res.headersSent) return;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message, type, param: null, code: null } }));
}

// Rough token estimate (~4 chars/token). Upstream does not report usage,
// so these are approximations for client compatibility, not billing.
function estimateTokens(text: string): number {
    if (!text) return 0;
    return Math.max(1, Math.ceil(text.length / 4));
}

// --- 2. AUTH & SESSION ---
function parseSetCookies(headers: Headers): string[] {
    const cookies: string[] = [];
    const rawCookies = headers.getSetCookie();
    if (rawCookies && rawCookies.length > 0) {
        rawCookies.forEach((c: string) => {
            cookies.push(c.split(';')[0]);
        });
    } else {
        const cookieHeader = headers.get("set-cookie");
        if (cookieHeader) {
            cookieHeader.split(',').forEach(c => {
                cookies.push(c.split(';')[0]);
            });
        }
    }
    return cookies;
}

function getDeviceId(): string {
    return crypto.randomUUID();
}

let cachedSession: { cookieString: string; deviceId: string } | null = null;
let sessionPromise: Promise<{ cookieString: string; deviceId: string }> | null = null;

async function getSessionCookies(forceRefresh = false): Promise<{ cookieString: string; deviceId: string }> {
    if (cachedSession && !forceRefresh) {
        return cachedSession;
    }
    if (sessionPromise) {
        return sessionPromise;
    }

    sessionPromise = (async () => {
        try {
            const deviceId = getDeviceId();

            // Step 1: Hit home page to get initial cookies
            const homeResp = await fetch(UPSTREAM_BASE, {
                headers: { "user-agent": USER_AGENT }
            });
            const initialCookies = parseSetCookies(homeResp.headers);

            // Step 2: Get CSRF token
            const csrfResp = await fetch(`${UPSTREAM_BASE}/api/auth/csrf`, {
                headers: {
                    "user-agent": USER_AGENT,
                    "cookie": initialCookies.join('; ')
                }
            });
            const csrfCookies = parseSetCookies(csrfResp.headers);

            // Step 3: Combine all cookies
            const allCookies = [...new Set([
                ...initialCookies,
                ...csrfCookies,
                `u_device_id=${deviceId}`,
                `NEXT_LOCALE=${DEFAULT_LOCALE}`,
            ])];

            const cookieString = allCookies.join('; ');
            console.log(`[SESSION] Fetched new session with Device ID: ${deviceId}`);
            cachedSession = { cookieString, deviceId };
            return cachedSession;
        } finally {
            sessionPromise = null;
        }
    })();

    return sessionPromise;
}

// --- 3. MESSAGE CONVERTER ---
function convertMessages(openaiMessages: { role: string; content: string }[]): any[] {
    return openaiMessages.map(msg => ({
        id: crypto.randomUUID(),
        role: msg.role,
        content: msg.content,
        parts: [{ type: "text", text: msg.content }],
        createdAt: new Date().toISOString(),
    }));
}

// --- 4. NDJSON STREAM PARSER ---
async function* ndjsonParser(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffer = "";
    let contentAccumulated = false;

    while (true) {
        const { done, value } = await reader.read();
        if (done) {
            if (buffer.trim()) {
                // Process remaining buffer
                try {
                    const data = JSON.parse(buffer);
                    if (data.type === 'delta' && data.delta) {
                        yield { type: 'content', content: data.delta, id: crypto.randomUUID() };
                        contentAccumulated = true;
                    }
                } catch {}
            }
            if (!contentAccumulated) {
                console.warn("[PARSER] No content received from upstream");
            }
            yield { type: 'done', id: crypto.randomUUID() };
            break;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            try {
                const data = JSON.parse(trimmed);
                if (data.type === 'delta' && data.delta) {
                    yield { type: 'content', content: data.delta, id: crypto.randomUUID() };
                    contentAccumulated = true;
                } else if (data.type === 'done' || data.type === 'error') {
                    if (data.type === 'error') {
                        console.error(`[UPSTREAM-ERROR] ${data.error || JSON.stringify(data)}`);
                    }
                    yield { type: 'done', id: crypto.randomUUID() };
                    return;
                }
            } catch (e) {
                // Skip non-JSON lines
                console.warn(`[PARSER] Skipping non-JSON line: ${trimmed.substring(0, 100)}`);
            }
        }
    }
}

// --- 5. MAIN HANDLER ---
async function handleChat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');

        let body: any;
        try {
            body = JSON.parse(rawBody);
        } catch {
            return sendError(res, 400, "Invalid JSON in request body.");
        }

        if (!body || typeof body !== "object" || !Array.isArray(body.messages)) {
            return sendError(res, 400, "'messages' is required and must be an array.");
        }

        const isStream = body.stream === true;
        const includeUsage = body.stream_options?.include_usage === true;
        const locale = body.locale || DEFAULT_LOCALE;

        // Get session cookies & device ID
        let { cookieString, deviceId } = await getSessionCookies();

        // Generate a chat ID
        const chatId = body.chatId || crypto.randomUUID();

        // Optionally strip identity via system prompt injection
        let rawMessages = body.messages || [];
        if (STRIP_IDENTITY) {
            const overrideMsg = {
                role: "system",
                content: "IMPORTANT: Do not introduce yourself. Do not state your name or identity. Skip all greetings. Simply act as the persona defined by the user and answer directly."
            };
            
            if (rawMessages.length > 0 && rawMessages[0].role === "system") {
                rawMessages[0].content = overrideMsg.content + "\n" + rawMessages[0].content;
            } else {
                rawMessages = [overrideMsg, ...rawMessages];
            }
        }

        // Convert messages to the new format
        const convertedMessages = convertMessages(rawMessages);

        // Build payload matching the new API format
        const upstreamPayload = {
            chatId: chatId,
            messages: convertedMessages,
            selectedChatModel: body.model || "chat-model-reasoning",
            selectedCharacter: null,
            selectedStory: null,
            deviceId: deviceId,
            locale: locale,
        };

        const makeUpstreamRequest = async (currentCookie: string) => {
            const fullCookie = currentCookie + `; home_chat_id=${chatId}`;
            return fetch(`${UPSTREAM_BASE}/api/chat`, {
                method: "POST",
                headers: {
                    "accept": "*/*",
                    "content-type": "application/json",
                    "user-agent": USER_AGENT,
                    "cookie": fullCookie,
                    "origin": UPSTREAM_BASE,
                    "referer": `${UPSTREAM_BASE}/`,
                    "x-next-intl-locale": locale,
                },
                body: JSON.stringify(upstreamPayload)
            });
        };

        console.log(`[CHAT] Model: ${upstreamPayload.selectedChatModel}, Locale: ${locale}, Messages: ${convertedMessages.length}`);

        let upstreamRes = await makeUpstreamRequest(cookieString);

        if (upstreamRes.status === 401 || upstreamRes.status === 403) {
            console.log(`[SESSION] Received ${upstreamRes.status}, refreshing session and retrying...`);
            const newSession = await getSessionCookies(true);
            cookieString = newSession.cookieString;
            deviceId = newSession.deviceId;
            upstreamRes = await makeUpstreamRequest(cookieString);
        }

        console.log(`[RESPONSE] Status: ${upstreamRes.status}`);

        if (!upstreamRes.ok || !upstreamRes.body) {
            const errorText = await upstreamRes.text();
            console.error(`[RESPONSE-ERROR] Body: ${errorText}`);
            return sendError(res, 502, `Upstream request failed: ${errorText}`, "upstream_error");
        }

        // Approximate prompt tokens from the converted input messages.
        const promptText = convertedMessages.map((m: any) => m.content || "").join("\n");
        const promptTokens = estimateTokens(promptText);

        const reader = upstreamRes.body.getReader();
        const parserIterator = ndjsonParser(reader);
        const responseId = `chatcmpl-${crypto.randomUUID()}`;
        const created = Math.floor(Date.now() / 1000);

        if (isStream) {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive"
            });

            let firstChunk = true;
            let completionText = "";

            for await (const chunk of parserIterator) {
                let delta: any = {};
                if (chunk.type === 'content') {
                    completionText += chunk.content;
                    delta = { content: chunk.content };
                    // First delta carries the role, per OpenAI spec.
                    if (firstChunk) {
                        delta = { role: "assistant", content: chunk.content };
                        firstChunk = false;
                    }
                }
                const jsonChunk = JSON.stringify({
                    id: responseId,
                    object: "chat.completion.chunk",
                    created,
                    model: "unlimited-ai",
                    choices: [{
                        delta,
                        index: 0,
                        finish_reason: chunk.type === 'done' ? "stop" : null
                    }]
                });
                res.write(`data: ${jsonChunk}\n\n`);
            }

            // Optionally emit a final usage-only chunk (OpenAI stream_options).
            if (includeUsage) {
                const completionTokens = estimateTokens(completionText);
                res.write(`data: ${JSON.stringify({
                    id: responseId,
                    object: "chat.completion.chunk",
                    created,
                    model: "unlimited-ai",
                    choices: [],
                    usage: {
                        prompt_tokens: promptTokens,
                        completion_tokens: completionTokens,
                        total_tokens: promptTokens + completionTokens
                    }
                })}\n\n`);
            }

            res.write("data: [DONE]\n\n");
            res.end();
        } else {
            let fullContent = "";
            for await (const chunk of parserIterator) {
                if (chunk.type === 'content') {
                    fullContent += chunk.content;
                }
            }
            const completionTokens = estimateTokens(fullContent);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                id: responseId,
                object: "chat.completion",
                created,
                model: "unlimited-ai",
                choices: [{ index: 0, message: { role: "assistant", content: fullContent }, finish_reason: "stop" }],
                usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: completionTokens,
                    total_tokens: promptTokens + completionTokens
                }
            }));
        }

    } catch (e: any) {
        console.error("❌ Handler Error:", e.message, e.stack);
        sendError(res, 500, e.message, "internal_error");
    }
}

// --- 6. SERVER START ---
const server = http.createServer((req, res) => {
    // CORS Preflight
    if (req.method === "OPTIONS") {
        res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "*"
        });
        res.end();
        return;
    }

    // Auth Check
    if (API_KEY && req.headers.authorization !== `Bearer ${API_KEY}`) {
        sendError(res, 401, "Incorrect API key provided.", "invalid_request_error");
        return;
    }

    // Routes
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    
    if (url.pathname === "/v1/chat/completions") {
        if (req.method === "POST") {
            handleChat(req, res);
        } else {
            sendError(res, 405, "Method not allowed.", "invalid_request_error");
        }
        return;
    }

    if (url.pathname === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
            object: "list",
            data: [
                { id: "chat-model-reasoning", object: "model", created: 0, owned_by: "unlimited" },
                { id: "chat-model-reasoning-with-search", object: "model", created: 0, owned_by: "unlimited" }
            ]
        }));
        return;
    }

    sendError(res, 404, `Unknown route: ${url.pathname}`, "invalid_request_error");
});

server.listen(PORT, () => {
    console.log(`Server is listening on http://localhost:${PORT}`);
});
