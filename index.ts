import { type ServeOptions } from "bun";

// --- 1. CONFIGURATION ---
const PORT = Number(Bun.env.PORT) || 3000;
const API_KEY = Bun.env.API_KEY;
const UPSTREAM_BASE = Bun.env.UPSTREAM_BASE || "https://app.unlimitedai.chat";
const USER_AGENT = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36";
const DEFAULT_LOCALE = Bun.env.LOCALE || "en";

console.log(`🚀 Server starting on port ${PORT}`);

// --- 2. AUTH & SESSION ---
function parseSetCookies(headers: Headers): string[] {
    const cookies: string[] = [];
    // @ts-ignore
    if (typeof headers.getSetCookie === 'function') {
        // @ts-ignore
        const rawCookies = headers.getSetCookie();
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

async function getSessionCookies(): Promise<{ cookieString: string; deviceId: string }> {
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
    console.log(`[SESSION] Device ID: ${deviceId}`);
    return { cookieString, deviceId };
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
async function handleChat(req: Request): Promise<Response> {
    try {
        const body = await req.json();
        const isStream = body.stream === true;
        const locale = body.locale || DEFAULT_LOCALE;

        // Get session cookies & device ID
        const { cookieString, deviceId } = await getSessionCookies();

        // Generate a chat ID
        const chatId = body.chatId || crypto.randomUUID();

        // Convert messages to the new format
        const convertedMessages = convertMessages(body.messages);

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

        // Set cookie with home_chat_id
        const fullCookie = cookieString + `; home_chat_id=${chatId}`;

        console.log(`[CHAT] Model: ${upstreamPayload.selectedChatModel}, Locale: ${locale}, Messages: ${convertedMessages.length}`);

        const upstreamRes = await fetch(`${UPSTREAM_BASE}/api/chat`, {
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

        console.log(`[RESPONSE] Status: ${upstreamRes.status}`);

        if (!upstreamRes.ok || !upstreamRes.body) {
            const errorText = await upstreamRes.text();
            console.error(`[RESPONSE-ERROR] Body: ${errorText}`);
            return Response.json({ error: "Upstream request failed", details: errorText }, { status: 502 });
        }

        const reader = upstreamRes.body.getReader();
        const parserIterator = ndjsonParser(reader);

        if (isStream) {
            const stream = new ReadableStream({
                async start(controller) {
                    for await (const chunk of parserIterator) {
                        const jsonChunk = JSON.stringify({
                            id: chunk.id,
                            object: "chat.completion.chunk",
                            created: Math.floor(Date.now() / 1000),
                            model: "unlimited-ai",
                            choices: [{
                                delta: chunk.type === 'content' ? { content: chunk.content } : {},
                                index: 0,
                                finish_reason: chunk.type === 'done' ? "stop" : null
                            }]
                        });
                        controller.enqueue(new TextEncoder().encode(`data: ${jsonChunk}\n\n`));
                    }
                    controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
                    controller.close();
                }
            });
            return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
        } else {
            let fullContent = "";
            for await (const chunk of parserIterator) {
                if (chunk.type === 'content') {
                    fullContent += chunk.content;
                }
            }
            return Response.json({
                id: crypto.randomUUID(),
                object: "chat.completion",
                created: Math.floor(Date.now() / 1000),
                model: "unlimited-ai",
                choices: [{ index: 0, message: { role: "assistant", content: fullContent }, finish_reason: "stop" }]
            });
        }

    } catch (e: any) {
        console.error("❌ Handler Error:", e.message, e.stack);
        return Response.json({ error: e.message }, { status: 500 });
    }
}

// --- 6. SERVER START ---
Bun.serve({
    port: PORT,
    async fetch(req) {
        if (req.method === "OPTIONS") {
            return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" }});
        }
        if (API_KEY && req.headers.get("Authorization") !== `Bearer ${API_KEY}`) {
            return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const url = new URL(req.url);
        if (url.pathname === "/v1/chat/completions") {
            return handleChat(req);
        }
        if (url.pathname === "/v1/models") {
            return Response.json({
                object: "list",
                data: [
                    { id: "chat-model-reasoning", object: "model", created: 0, owned_by: "unlimited" },
                    { id: "chat-model-reasoning-with-search", object: "model", created: 0, owned_by: "unlimited" }
                ]
            });
        }
        return new Response("OK", { status: 200 });
    }
});
