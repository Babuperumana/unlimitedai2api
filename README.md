# unlimitedai2api

An **OpenAI-compatible API proxy** for an upstream AI chat service.

It exposes standard OpenAI endpoints (`/v1/chat/completions`, `/v1/models`) on top of the
upstream service's private web backend, so you can use it with any OpenAI-compatible
client, SDK, or tool (LangChain, LibreChat, the official `openai` SDK, etc.) — with full
streaming support.

> ⚠️ This project talks to an upstream service's undocumented web endpoints. Use it responsibly
> and at your own risk; it may break if the upstream service changes, and its use may not be
> permitted by the upstream service's terms.

---

## Features

- 🔌 **Drop-in OpenAI compatibility** — works with the official `openai` SDK out of the box
- 🌊 **Streaming (SSE)** and non-streaming responses
- 📊 **`usage` token counts** (approximate) in both modes, incl. `stream_options.include_usage`
- 🔑 **Optional API-key gate** (`Authorization: Bearer <key>`)
- 🍪 **Automatic session bootstrapping** (cookies + CSRF + device id) with auto-refresh on 401/403
- 🧹 **Identity stripping** — optional system-prompt injection so the model answers as a neutral assistant
- 🐳 **Dockerized** multi-stage build
- 🪶 **Zero framework** — plain `node:http`, only dependency is `dotenv`

---

## Quick start

### Prerequisites
- Node.js 20+ (tested on Node 24)

### Install & run (dev)

```bash
npm install
cp .env.example .env   # then edit values
npm run dev            # runs index.ts via tsx with hot TypeScript
```

### Build & run (production)

```bash
npm run build          # compiles TypeScript -> dist/
npm start              # runs dist/index.js
```

The server listens on `http://localhost:3000` by default.

---

## Configuration

Set via environment variables (or a `.env` file — see `.env.example`):

| Variable         | Default                          | Description |
|------------------|----------------------------------|-------------|
| `PORT`           | `3000`                           | Port the server listens on |
| `API_KEY`        | *(unset)*                        | If set, clients must send `Authorization: Bearer <API_KEY>`. Leave unset for a public/open server (not recommended). |
| `UPSTREAM_BASE`  | *(preconfigured)*                | Upstream base URL. Preconfigured in code; only override if the upstream domain changes. |
| `LOCALE`         | `en`                             | Default locale sent upstream (`en`, `vi`, `ja`, `ko`, `zh`, `ml`, …). Overridable per request via the `locale` body field. |
| `STRIP_IDENTITY` | `true`                           | Inject a system prompt telling the model not to introduce itself / reveal its identity. Set to `false` to disable. |

> 🔒 `.env` is gitignored — never commit your real `API_KEY`.

---

## API

### `POST /v1/chat/completions`

OpenAI Chat Completions-compatible. Requires `Authorization: Bearer <API_KEY>` if `API_KEY` is set.

**Request body**

| Field           | Type      | Notes |
|-----------------|-----------|-------|
| `messages`      | array     | **Required.** OpenAI-style `{role, content}` messages. |
| `model`         | string    | Forwarded as `selectedChatModel`. Defaults to `chat-model-reasoning`. |
| `stream`        | boolean   | `true` for SSE streaming. Default `false`. |
| `stream_options`| object    | `{ "include_usage": true }` to emit a final `usage` chunk when streaming. |
| `locale`        | string    | Overrides the default `LOCALE` for this request. |

**Example — non-streaming**

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-yourkey" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "chat-model-reasoning",
    "messages": [{ "role": "user", "content": "Hello!" }]
  }'
```

**Example — streaming**

```bash
curl -N http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-yourkey" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "chat-model-reasoning",
    "stream": true,
    "stream_options": { "include_usage": true },
    "messages": [{ "role": "user", "content": "Count to 5" }]
  }'
```

**Example — official OpenAI SDK (Node)**

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://localhost:3000/v1",
  apiKey: "sk-yourkey",
});

const res = await client.chat.completions.create({
  model: "chat-model-reasoning",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(res.choices[0].message.content);
```

### `GET /v1/models`

Lists available models:

```json
{
  "object": "list",
  "data": [
    { "id": "chat-model-reasoning", "object": "model", "created": 0, "owned_by": "unlimited" },
    { "id": "chat-model-reasoning-with-search", "object": "model", "created": 0, "owned_by": "unlimited" }
  ]
}
```

### Errors

All errors return the OpenAI error shape with an appropriate HTTP status:

```json
{ "error": { "message": "Invalid JSON in request body.", "type": "invalid_request_error", "param": null, "code": null } }
```

| Status | When |
|--------|------|
| `400`  | Invalid JSON body, or missing/invalid `messages` |
| `401`  | Missing/incorrect API key (when `API_KEY` is set) |
| `404`  | Unknown route |
| `405`  | Non-POST on `/v1/chat/completions` |
| `502`  | Upstream request failed |
| `500`  | Unexpected internal error |

---

## Docker

```bash
# Build
docker build -t unlimitedai2api .

# Run
docker run -p 3000:3000 \
  -e API_KEY=sk-yourkey \
  -e LOCALE=en \
  unlimitedai2api
```

---

## How it works

1. **Session bootstrap** — on first request the proxy hits the upstream homepage and
   `/api/auth/csrf` to collect cookies, generates a random `u_device_id`, and caches the
   combined session. It auto-refreshes on a `401`/`403` and retries once.
2. **Request translation** — OpenAI `messages` are converted into the upstream message format
   (adding `id`, `parts`, `createdAt`) and POSTed to `/api/chat` with browser-like headers.
3. **Response translation** — the upstream **NDJSON** stream (`{type:"delta", delta:"…"}`) is
   parsed and re-emitted as OpenAI SSE chunks (streaming) or a single `chat.completion` object
   (non-streaming), with a `usage` block.

> **Note on `usage`:** the upstream service does not report token counts, so `usage` values are
> approximated (~4 characters per token) for client compatibility — not suitable for billing.

---

## Notes & limitations

- A single upstream session is shared across all clients (fine for personal use).
- `usage` counts are estimates, not exact.
- The response always reports `model: "unlimited-ai"` regardless of the requested model.
- Depends on the upstream service's private endpoints, which may change without notice.

## License

ISC
