# AGENTS.md

## Architecture Overview

This project is a multi-channel AI API gateway running on **Netlify Server** (`netlify/server/index.ts`) paired with a static Vite + React control-plane frontend (`src/` built to `dist/`).

- Static files in `dist/` (`/` and `/assets/*`) are served directly by Netlify's CDN.
- All API and gateway routes fall through to the Netlify Server (`export const config: Config = { path: ['/*'] }`). Do **not** add an SPA catch-all redirect `/* /index.html 200`, as that would intercept backend proxy routes.

## Key Files & Directories

- `netlify/server/config.ts`: Hardcoded gateway client API key (`GATEWAY_API_KEY`), 50 MB size limits, channel definitions (`CHANNELS`), unavailable external integration notes (`UNAVAILABLE_INTEGRATIONS`), official Netlify AI Gateway model catalog fallback (`PLATFORM_PROVIDER_CATALOG`), upstream credential resolution (`resolveChannelUpstream`), and `/v1`-deduplicating `joinUpstreamUrl`.
- `netlify/server/auth.ts`: Multi-header credential extraction (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, Gemini `?key=`), timing-safe verification, conflicting-credential rejection (`401`), client credential stripping, and upstream header injection (`buildUpstreamHeaders`).
- `netlify/server/registry.ts`: `ModelRegistry` with per-channel paginated discovery, TTL cache, forced refresh on unknown model lookup, collision namespacing (`<channel>:<model>`), and per-channel failure isolation.
- `netlify/server/stream.ts`: Backpressure-aware stream piping (`pipeRawUpstreamStream`), SSE headers + 5-second keepalive comments, `AbortController` tied to `res.on('close')` with `!res.writableFinished`, and incremental SSE parser (`iterateSseEvents`).
- `netlify/server/converter.ts`: Plain-text OpenAI Chat Completions <-> Anthropic Messages and Google Gemini `generateContent` converters (non-streaming and streaming SSE), strictly rejecting tools, multimodal blocks, `n > 1`, and unmappable parameters with `400`.
- `netlify/server/proxy.ts`: Gateway HTTP handlers for `/healthz`, `/api/channels`, `/api/models/refresh`, `/v1/models`, `/v1/chat/completions`, `/v1/responses`, and native passthrough routes.
- `netlify/server/index.ts`: Express 5 app wrapped in `http.createServer(app)`. Native passthrough routes are mounted **before** `express.json()` so multipart boundaries, binary bodies, and unknown JSON fields remain untouched.
- `src/App.tsx`: Browser control plane UI; stores the user-entered gateway key only in React state / `sessionStorage` and never embeds secrets in client code.
- `tests/gateway.test.ts`: Vitest integration suite using a local mock upstream HTTP server.

## Conventions & Non-Obvious Decisions

1. **Unified Netlify AI Gateway Routing**: Netlify AI Gateway (`NETLIFY_AI_GATEWAY_URL`, `https://ai.netlify.com/.netlify/ai` or site `/.netlify/ai`) routes Anthropic `/v1/messages`, OpenAI `/v1/chat/completions` & `/v1/responses`, OpenRouter `/v1/chat/completions`, Meta `/v1/chat/completions`, Gemini `/v1beta/models/...`, and Typesafe `/v1/systemone` at the gateway root without extra `/anthropic` path prefixes. `joinUpstreamUrl` also strips duplicate `/v1` segments if a channel base URL already ends with `/v1`.
2. **Gateway Client Key**: Per project requirements, `GATEWAY_API_KEY` is configured directly in `netlify/server/config.ts` without reading `process.env.PROXY_API_KEY` or `.env`.
3. **Never Expose Upstream Secrets**: Client credentials are always stripped before forwarding, and `/api/channels` returns only non-sensitive metadata.
