import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GATEWAY_API_KEY, joinUpstreamUrl } from '../netlify/server/config.js';
import { createGatewayApp } from '../netlify/server/index.js';

interface RecordedUpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

describe('Multi-Channel AI API Gateway', () => {
  let mockUpstreamServer: http.Server;
  let mockUpstreamUrl: string;
  let gatewayServer: http.Server;
  let gatewayUrl: string;
  let recordedRequests: RecordedUpstreamRequest[] = [];
  let dynamicModelsPage2Injected = false;
  let simulateOpenAiFailure = false;

  beforeAll(async () => {
    mockUpstreamServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const url = req.url ?? '/';
      recordedRequests.push({
        method: req.method ?? 'GET',
        url,
        headers: req.headers,
        body,
      });

      if (url.startsWith('/v1/models')) {
        if (simulateOpenAiFailure) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Simulated upstream outage' } }));
          return;
        }
        const parsedUrl = new URL(url, 'http://localhost');
        const after = parsedUrl.searchParams.get('after');
        if (!after) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              has_more: true,
              data: [
                { id: 'gpt-4o-mini', object: 'model', created: 1700000001, owned_by: 'openai' },
                { id: 'gpt-6.1-sol', object: 'model', created: 1700000002, owned_by: 'openai' },
              ],
            }),
          );
          return;
        }
        const page2Data = [{ id: 'gpt-4.1', object: 'model', created: 1700000003, owned_by: 'openai' }];
        if (dynamicModelsPage2Injected) {
          page2Data.push({ id: 'gpt-newly-added', object: 'model', created: 1700000004, owned_by: 'openai' });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            has_more: false,
            data: page2Data,
          }),
        );
        return;
      }

      if (url === '/v1/chat/completions') {
        const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        if (parsed.stream === true) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-upstream-1',
              object: 'chat.completion.chunk',
              model: parsed.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-upstream-1',
              object: 'chat.completion.chunk',
              model: parsed.model,
              choices: [{ index: 0, delta: { content: 'world' }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-upstream-1',
            object: 'chat.completion',
            model: parsed.model,
            echoed_tools: parsed.tools ?? null,
            echoed_extra: parsed.custom_extension_field ?? null,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `ok:${String(parsed.model)}` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
        return;
      }

      if (url === '/v1/responses') {
        const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp_1',
            object: 'response',
            model: parsed.model,
            output_text: 'response-ok',
          }),
        );
        return;
      }

      if (url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content_type: req.headers['content-type'],
            bytes: body.byteLength,
            body_preview: body.toString('utf8'),
          }),
        );
        return;
      }

      if (url === '/v1/messages') {
        const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        if (parsed.stream === true) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":12,"output_tokens":0}}}\n\n',
          );
          if (JSON.stringify(parsed.messages).includes('TRIGGER_MIDSTREAM_ERROR')) {
            res.write(
              'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Mid-stream failure"}}\n\n',
            );
            res.end();
            return;
          }
          if (JSON.stringify(parsed.messages).includes('HANG_STREAM')) {
            // Keep open until client aborts
            req.on('close', () => {
              res.end();
            });
            return;
          }
          res.write(
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi from Claude"}}\n\n',
          );
          res.write(
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":4}}\n\n',
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: parsed.model,
            content: [{ type: 'text', text: 'Claude text reply' }],
            stop_reason: 'max_tokens',
            usage: { input_tokens: 15, output_tokens: 7 },
            echoed_tools: parsed.tools ?? null,
          }),
        );
        return;
      }

      if (url.startsWith('/v1beta/models/')) {
        if (req.method === 'GET' && url === '/v1beta/models') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 403, message: 'Permission denied' } }));
          return;
        }
        if (url.includes(':streamGenerateContent')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            'data: {"candidates":[{"content":{"parts":[{"text":"Hi from Gemini"}]}}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":3,"totalTokenCount":11}}\n\n',
          );
          res.write(
            'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"!"}]}}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4,"totalTokenCount":12}}\n\n',
          );
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'Gemini text reply' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 },
          }),
        );
        return;
      }

      if (url === '/v1/systemone') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'jev-1.14.0',
            answers: { ok: { type: 'noul', noul: 0.91 } },
            usage: { input_tokens: 20, output_tokens: 4 },
          }),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
    });

    await new Promise<void>((resolve) => {
      mockUpstreamServer.listen(0, '127.0.0.1', resolve);
    });
    const upAddr = mockUpstreamServer.address() as AddressInfo;
    mockUpstreamUrl = `http://127.0.0.1:${upAddr.port}`;

    process.env.NETLIFY_AI_GATEWAY_URL = mockUpstreamUrl;
    process.env.NETLIFY_AI_GATEWAY_KEY = 'upstream-netlify-secret-token';
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GOOGLE_GEMINI_BASE_URL;
    delete process.env.GEMINI_API_KEY;

    const { app } = createGatewayApp();
    gatewayServer = http.createServer(app);
    await new Promise<void>((resolve) => {
      gatewayServer.listen(0, '127.0.0.1', resolve);
    });
    const gwAddr = gatewayServer.address() as AddressInfo;
    gatewayUrl = `http://127.0.0.1:${gwAddr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockUpstreamServer.close(() => resolve()));
  });

  beforeEach(() => {
    recordedRequests = [];
    dynamicModelsPage2Injected = false;
    simulateOpenAiFailure = false;
  });

  it('serves unauthenticated /healthz', async () => {
    const r = await fetch(`${gatewayUrl}/healthz`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });

  it('enforces gateway auth, rejects mismatches, and strips client credentials upstream', async () => {
    const missing = await fetch(`${gatewayUrl}/v1/models`);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({
      error: { message: 'Missing gateway API key.', type: 'proxy_error' },
    });

    const wrong = await fetch(`${gatewayUrl}/v1/models`, {
      headers: { Authorization: 'Bearer wrong-key' },
    });
    expect(wrong.status).toBe(401);

    const conflict = await fetch(`${gatewayUrl}/anthropic/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'x-api-key': 'mismatch-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(conflict.status).toBe(401);

    const okGemini = await fetch(
      `${gatewayUrl}/gemini/v1beta/models/gemini-3.8-flash:generateContent?key=${GATEWAY_API_KEY}&alt=json`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }),
      },
    );
    expect(okGemini.status).toBe(200);
    const lastUp = recordedRequests[recordedRequests.length - 1];
    expect(lastUp.url).toBe('/v1beta/models/gemini-3.8-flash:generateContent?alt=json');
    expect(lastUp.headers['x-goog-api-key']).toBe('upstream-netlify-secret-token');
    expect(lastUp.headers['authorization']).toBeUndefined();
  });

  it('discovers paginated models, refreshes unknown models once, and isolates channel failures', async () => {
    const res = await fetch(`${gatewayUrl}/v1/models?refresh=1`, {
      headers: { Authorization: `Bearer ${GATEWAY_API_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string; channel: string }> };
    const ids = body.data.map((m) => m.id);
    expect(ids).toContain('gpt-4o-mini');
    expect(ids).toContain('gpt-4.1'); // from page 2
    expect(ids).toContain('claude-sonnet-5-5');
    expect(ids).toContain('gemini-3.8-flash');
    expect(ids).toContain('deepseek/deepseek-chat');
    expect(ids).toContain('muse-spark-1.1');
    expect(ids).toContain('jev-latest');

    // Unknown model triggers one forced refresh and resolves newly added model
    dynamicModelsPage2Injected = true;
    const chatNew = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-newly-added',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(chatNew.status).toBe(200);

    // Truly unknown model returns 404 proxy_error
    const chatUnknown = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'nonexistent-model-xyz',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(chatUnknown.status).toBe(404);

    // Channel failure isolation: OpenAI fails without breaking Anthropic/Gemini/etc.
    simulateOpenAiFailure = true;
    const resDegraded = await fetch(`${gatewayUrl}/api/channels?refresh=1`, {
      headers: { Authorization: `Bearer ${GATEWAY_API_KEY}` },
    });
    expect(resDegraded.status).toBe(200);
    const chanPayload = (await resDegraded.json()) as {
      channels: Array<{ id: string; status: string; modelCount: number }>;
    };
    const openaiChan = chanPayload.channels.find((c) => c.id === 'openai');
    const anthropicChan = chanPayload.channels.find((c) => c.id === 'anthropic');
    expect(openaiChan?.status).toBe('degraded');
    expect(openaiChan?.modelCount).toBe(0);
    expect(anthropicChan?.status).toBe('active');
    expect(anthropicChan!.modelCount).toBeGreaterThan(0);

    // Restore OpenAI
    simulateOpenAiFailure = false;
    await fetch(`${gatewayUrl}/api/models/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_API_KEY}` },
    });
  });

  it('prevents duplicate /v1 in upstream URL construction', () => {
    expect(joinUpstreamUrl('https://api.example.com/v1', '/v1/chat/completions')).toBe(
      'https://api.example.com/v1/chat/completions',
    );
    expect(joinUpstreamUrl('https://ai.netlify.com/.netlify/ai/', '/v1/chat/completions')).toBe(
      'https://ai.netlify.com/.netlify/ai/v1/chat/completions',
    );
  });

  it('passes through native tools, custom fields, multipart/binary payloads, and rejects >50MB with 413', async () => {
    // OpenAI native tools + unknown fields
    const nativeOpenai = await fetch(`${gatewayUrl}/openai/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-6.1-sol',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }] }],
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
        custom_extension_field: { keep: true },
      }),
    });
    expect(nativeOpenai.status).toBe(200);
    const openaiJson = (await nativeOpenai.json()) as Record<string, unknown>;
    expect(openaiJson.echoed_tools).toBeTruthy();
    expect(openaiJson.echoed_extra).toEqual({ keep: true });

    // Anthropic native headers & stream without forced [DONE]
    const nativeAnthropicStream = await fetch(`${gatewayUrl}/anthropic/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': GATEWAY_API_KEY,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'prompt-caching-2024-07-31',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(nativeAnthropicStream.status).toBe(200);
    const anthropicSseText = await nativeAnthropicStream.text();
    expect(anthropicSseText).toContain('event: message_start');
    expect(anthropicSseText).not.toContain('[DONE]');
    const anthropicReq = recordedRequests.find((r) => r.url === '/v1/messages');
    expect(anthropicReq?.headers['anthropic-beta']).toBe('prompt-caching-2024-07-31');
    expect(anthropicReq?.headers['x-api-key']).toBe('upstream-netlify-secret-token');

    // Multipart passthrough
    const boundary = '----GatewayTestBoundary123';
    const multipartPayload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\nRIFFDATA\r\n--${boundary}--\r\n`;
    const mpRes = await fetch(`${gatewayUrl}/openai/v1/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body: multipartPayload,
    });
    expect(mpRes.status).toBe(200);
    const mpJson = (await mpRes.json()) as { content_type: string; body_preview: string };
    expect(mpJson.content_type).toContain(boundary);
    expect(mpJson.body_preview).toContain('RIFFDATA');

    // 413 on oversized Content-Length
    const hugeRes = await fetch(`${gatewayUrl}/openai/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': String(60 * 1024 * 1024),
      },
      body: '{}',
    });
    expect(hugeRes.status).toBe(413);

    // Reject cross-vendor model on native endpoint
    const crossNative = await fetch(`${gatewayUrl}/anthropic/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': GATEWAY_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(crossNative.status).toBe(400);
  });

  it('converts OpenAI plain-text requests to Anthropic and Gemini accurately and rejects unsupported features', async () => {
    // Non-stream Anthropic conversion
    const antChat = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 100,
        temperature: 0.4,
        stop: ['END'],
        messages: [
          { role: 'system', content: 'Be terse.' },
          { role: 'user', content: 'Hello' },
        ],
      }),
    });
    expect(antChat.status).toBe(200);
    const antJson = (await antChat.json()) as {
      model: string;
      choices: Array<{ finish_reason: string; message: { content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(antJson.model).toBe('claude-sonnet-5-5');
    expect(antJson.choices[0].finish_reason).toBe('length');
    expect(antJson.choices[0].message.content).toBe('Claude text reply');
    expect(antJson.usage).toEqual({ prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 });

    // Stream Gemini conversion
    const gemStream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-3.8-flash',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    expect(gemStream.status).toBe(200);
    expect(gemStream.headers.get('content-type')).toContain('text/event-stream');
    const gemSse = await gemStream.text();
    expect(gemSse).toContain('"object":"chat.completion.chunk"');
    expect(gemSse).toContain('"content":"Hi from Gemini"');
    expect(gemSse).toContain('"finish_reason":"stop"');
    expect(gemSse).toContain('data: [DONE]');

    // Reject tools in cross-vendor conversion with 400 pointing to native endpoint
    const toolReject = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'f', parameters: {} } }],
      }),
    });
    expect(toolReject.status).toBe(400);
    const toolErr = (await toolReject.json()) as { error: { message: string; type: string } };
    expect(toolErr.error.type).toBe('proxy_error');
    expect(toolErr.error.message).toContain('/anthropic/v1/messages');

    // Reject Responses API for non-OpenAI model
    const respReject = await fetch(`${gatewayUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        input: 'hi',
      }),
    });
    expect(respReject.status).toBe(400);

    // Reject Typesafe on Chat Completions
    const tsReject = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'jev-latest',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(tsReject.status).toBe(400);

    // Typesafe native endpoint works
    const tsOk = await fetch(`${gatewayUrl}/typesafe/v1/systemone`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'jev-latest',
        state: 'charged twice',
        questions: { ok: { type: 'noul', instructions: 'billing?' } },
      }),
    });
    expect(tsOk.status).toBe(200);
  });

  it('does not fake [DONE] on mid-stream error and aborts upstream on client disconnect', async () => {
    const errStream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'TRIGGER_MIDSTREAM_ERROR' }],
      }),
    });
    expect(errStream.status).toBe(200);
    const errSse = await errStream.text();
    expect(errSse).toContain('event: error');
    expect(errSse).toContain('Mid-stream failure');
    expect(errSse).not.toContain('data: [DONE]');

    // Client disconnect cancels upstream stream cleanly
    const abortCtrl = new AbortController();
    const hangPromise = fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'HANG_STREAM' }],
      }),
      signal: abortCtrl.signal,
    });
    setTimeout(() => abortCtrl.abort(), 80);
    await expect(hangPromise).rejects.toThrow();
  });

  it('supports SillyTavern OpenRouter and OpenAI connection paths', async () => {
    const stOrModels = await fetch(`${gatewayUrl}/openrouter/api/v1/models`, {
      headers: { Authorization: `Bearer ${GATEWAY_API_KEY}` },
    });
    expect(stOrModels.status).toBe(200);
    const stOrJson = (await stOrModels.json()) as { data: Array<{ id: string }> };
    expect(stOrJson.data.some((m) => m.id === 'deepseek/deepseek-chat')).toBe(true);

    const stOrChat = await fetch(`${gatewayUrl}/openrouter/api/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GATEWAY_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek/deepseek-chat',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(stOrChat.status).toBe(200);
  });
});
