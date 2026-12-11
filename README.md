# Switchboard — Multi-Channel Netlify AI Gateway

A multi-channel AI API gateway built on **Netlify Server** and **Netlify AI Gateway**. It unifies **OpenAI**, **Anthropic**, **Google Gemini**, **OpenRouter**, **Meta Muse**, and **Typesafe System One** under Netlify account-credit billing with zero upstream vendor API keys required from the user.

## Key Capabilities

- **Dynamic Model Discovery & Unified Registry (`GET /v1/models`)**: Discovers models per channel with pagination and TTL caching, falls back to the official Netlify AI Gateway provider catalog for channels without a `/models` listing endpoint, isolates channel failures, namespaces colliding model IDs, and refreshes once automatically on unknown model lookups.
- **Native Protocol Passthrough**: Preserves HTTP methods, paths, query parameters, JSON/multipart/binary payloads (up to 50 MB), tool definitions/calls, multimodal blocks, prompt caching headers, and raw SSE streams without protocol translation:
  - OpenAI: `/openai/v1/*` (and `/native/openai/*`)
  - Anthropic: `/anthropic/v1/*`, `/v1/messages*` (and `/native/anthropic/*`)
  - Google Gemini: `/gemini/v1beta/*`, `/v1beta/*` (and `/native/gemini/*`)
  - OpenRouter: `/openrouter/v1/*`, `/openrouter/api/v1/*` (and `/native/openrouter/*`)
  - Meta: `/meta/v1/*` (and `/native/meta/*`)
  - Typesafe: `/typesafe/v1/*` (and `/native/typesafe/*`)
- **OpenAI-Compatible Gateway (`/v1/chat/completions`, `/v1/responses`)**:
  - Passes OpenAI, OpenRouter, and Meta Chat Completions (and OpenAI Responses) natively.
  - Translates plain-text Chat Completions to Anthropic Messages and Google Gemini `generateContent` / `streamGenerateContent` (SSE with 5s keepalive comments, backpressure, `AbortController` disconnect cancellation, and accurate `usage` / `finish_reason`).
  - Explicitly rejects unsupported cross-vendor features (tools, images, audio, files, unmappable parameters, cross-vendor `/v1/responses`) with `400` errors pointing to the native channel endpoint.
- **Control Plane UI (`/`)**: Browser dashboard for checking `/healthz`, inspecting channel connectivity, searching the model registry, copying SillyTavern connection URLs, and running live gateway test requests.

## Tech Stack

- **Runtime**: Netlify Server (`@netlify/server`, Node.js `http.Server` + Express 5)
- **Upstream**: Netlify AI Gateway (`NETLIFY_AI_GATEWAY_URL`, `NETLIFY_AI_GATEWAY_KEY`, and per-provider injected variables)
- **Frontend**: Vite + React 19 + Tailwind CSS v4 + TypeScript
- **Testing**: Vitest

## Running Locally

```bash
npm install
/opt/buildhome/node-deps/node_modules/.bin/netlify dev --port 8889
```

- Health check (unauthenticated): `GET /healthz` -> `{"ok":true}`
- Gateway API calls require the configured gateway API key via `Authorization: Bearer <key>`, `x-api-key: <key>`, or `x-goog-api-key: <key>`.
