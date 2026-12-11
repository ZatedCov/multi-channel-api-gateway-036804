import type { Request, Response } from 'express';
import {
  buildUpstreamHeaders,
  sendGatewayError,
  stripKeyQueryParam,
  validateGatewayAuth,
  type ErrorStyle,
} from './auth.js';
import {
  CHANNELS,
  MAX_BODY_BYTES,
  UNAVAILABLE_INTEGRATIONS,
  UPSTREAM_CONNECT_TIMEOUT_MS,
  joinUpstreamUrl,
  resolveChannelUpstream,
  type ChannelId,
} from './config.js';
import {
  ConversionRejectionError,
  buildAnthropicRequestBody,
  buildGeminiRequestBody,
  convertAnthropicResponseToOpenAI,
  convertGeminiResponseToOpenAI,
  streamAnthropicToOpenAISSE,
  streamGeminiToOpenAISSE,
  validateAndNormalizePlainChat,
} from './converter.js';
import { ModelRegistry } from './registry.js';
import {
  attachClientDisconnectController,
  pipeRawUpstreamStream,
  setSSEHeaders,
  type FlushableResponse,
} from './stream.js';

export class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeded the ${Math.round(limitBytes / (1024 * 1024))}MB limit.`);
    this.name = 'PayloadTooLargeError';
  }
}

export async function readRawBodyWithLimit(
  req: Request,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<Buffer> {
  const declaredLenHeader = req.headers['content-length'];
  if (typeof declaredLenHeader === 'string') {
    const parsed = Number(declaredLenHeader);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Request stream aborted by client while reading body.'));
    };

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function errorStyleForChannel(channelId: ChannelId): ErrorStyle {
  if (channelId === 'anthropic') return 'anthropic';
  if (channelId === 'gemini') return 'gemini';
  return 'openai';
}

function copyUpstreamResponseHeaders(upstreamResp: Response | globalThis.Response, res: Response): boolean {
  let isSse = false;
  upstreamResp.headers.forEach((value, rawKey) => {
    const key = rawKey.toLowerCase();
    if (
      key === 'transfer-encoding' ||
      key === 'connection' ||
      key === 'keep-alive' ||
      key === 'content-encoding' ||
      key === 'content-length'
    ) {
      return;
    }
    if (key === 'content-type' && value.toLowerCase().includes('text/event-stream')) {
      isSse = true;
    }
    res.setHeader(key, value);
  });
  return isSse;
}

export interface GatewayContext {
  registry: ModelRegistry;
  fetchImpl: typeof fetch;
}

export function createGatewayHandlers(options: { registry?: ModelRegistry; fetchImpl?: typeof fetch } = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const registry = options.registry ?? new ModelRegistry({ fetchImpl });

  async function handleHealthz(_req: Request, res: Response): Promise<void> {
    res.status(200).json({ ok: true });
  }

  async function handleGetChannels(req: Request, res: Response): Promise<void> {
    const auth = validateGatewayAuth(req, {
      allowedSources: ['authorization', 'x-api-key'],
    });
    if (!auth.ok) {
      sendGatewayError(res, 'openai', auth.status ?? 401, auth.message ?? 'Unauthorized');
      return;
    }

    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const snapshot = await registry.getSnapshot(forceRefresh);

    res.status(200).json({
      ok: true,
      refreshed_at: snapshot.refreshedAt,
      total_models: snapshot.models.length,
      channels: Object.values(snapshot.channels),
      unavailable_integrations: UNAVAILABLE_INTEGRATIONS,
    });
  }

  async function handleRefreshModels(req: Request, res: Response): Promise<void> {
    const auth = validateGatewayAuth(req, {
      allowedSources: ['authorization', 'x-api-key'],
    });
    if (!auth.ok) {
      sendGatewayError(res, 'openai', auth.status ?? 401, auth.message ?? 'Unauthorized');
      return;
    }

    const snapshot = await registry.getSnapshot(true);
    res.status(200).json({
      ok: true,
      refreshed_at: snapshot.refreshedAt,
      total_models: snapshot.models.length,
      channels: Object.values(snapshot.channels),
    });
  }

  async function handleListModels(req: Request, res: Response): Promise<void> {
    const auth = validateGatewayAuth(req, {
      allowedSources: ['authorization'],
    });
    if (!auth.ok) {
      sendGatewayError(res, 'openai', auth.status ?? 401, auth.message ?? 'Unauthorized');
      return;
    }

    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const snapshot = await registry.getSnapshot(forceRefresh);

    res.status(200).json({
      object: 'list',
      data: snapshot.models.map((m) => ({
        id: m.externalId,
        object: 'model',
        created: m.created ?? Math.floor(Date.parse(m.refreshedAt) / 1000),
        owned_by: m.ownedBy,
        channel: m.channel,
        vendor: m.vendor,
        upstream_id: m.upstreamModelId,
        protocols: m.protocols,
        capabilities: m.capabilities,
        discovery_method: m.discoveryMethod,
        refreshed_at: m.refreshedAt,
      })),
    });
  }

  async function forwardNativeRequest(
    req: Request,
    res: FlushableResponse,
    channelId: ChannelId,
    subPath: string,
    rawBody: Buffer,
    options: {
      overrideBody?: Buffer;
      overrideContentType?: string;
    } = {},
  ): Promise<void> {
    const style = errorStyleForChannel(channelId);
    const upstream = resolveChannelUpstream(channelId);
    if (!upstream) {
      sendGatewayError(
        res,
        style,
        503,
        `Channel "${channelId}" is not configured in Netlify runtime credentials.`,
      );
      return;
    }

    const rawUrl = req.originalUrl || req.url;
    const qIndex = rawUrl.indexOf('?');
    const rawSearch = qIndex >= 0 ? rawUrl.slice(qIndex) : '';
    const sanitizedSearch = channelId === 'gemini' ? stripKeyQueryParam(rawSearch) : rawSearch;
    const targetUrl = joinUpstreamUrl(upstream.baseUrl, subPath, sanitizedSearch);

    const headers = buildUpstreamHeaders(req.headers, channelId, upstream.apiKey, {
      ...(options.overrideContentType ? { 'content-type': options.overrideContentType } : {}),
    });

    const bodyToSend = options.overrideBody ?? rawBody;
    const method = req.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && bodyToSend.byteLength > 0;

    const { controller, cleanup } = attachClientDisconnectController(res);
    const connectTimer = setTimeout(() => {
      if (!res.headersSent) {
        controller.abort(new Error('Upstream connection timeout'));
      }
    }, UPSTREAM_CONNECT_TIMEOUT_MS);

    try {
      const upstreamResp = await fetchImpl(targetUrl, {
        method,
        headers,
        body: hasBody ? new Uint8Array(bodyToSend) : undefined,
        signal: controller.signal,
      });
      clearTimeout(connectTimer);

      res.status(upstreamResp.status);
      const isSse = copyUpstreamResponseHeaders(upstreamResp, res);
      if (isSse) {
        setSSEHeaders(res);
      }
      await pipeRawUpstreamStream(upstreamResp.body, res, controller, {
        sendSseKeepalive: isSse,
      });
    } catch (err) {
      clearTimeout(connectTimer);
      if (controller.signal.aborted || res.writableEnded || res.destroyed) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }
      const message = err instanceof Error ? err.message : 'Upstream request failed';
      if (!res.headersSent) {
        sendGatewayError(res, style, 502, `Upstream ${channelId} error: ${message}`);
      } else {
        res.end();
      }
    } finally {
      clearTimeout(connectTimer);
      cleanup();
    }
  }

  /**
   * Native channel passthrough entrypoint: preserves HTTP method, sub-path, query string,
   * JSON/multipart/binary payloads, tool calls, multimodal blocks, and native SSE events.
   */
  async function handleNativeChannel(
    req: Request,
    res: FlushableResponse,
    channelId: ChannelId,
    rawSubPath: string,
  ): Promise<void> {
    const style = errorStyleForChannel(channelId);
    const auth = validateGatewayAuth(req, {
      allowedSources:
        channelId === 'gemini'
          ? ['authorization', 'x-api-key', 'x-goog-api-key', 'query:key']
          : ['authorization', 'x-api-key'],
      allowQueryKey: channelId === 'gemini',
    });
    if (!auth.ok) {
      sendGatewayError(res, style, auth.status ?? 401, auth.message ?? 'Unauthorized');
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readRawBodyWithLimit(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendGatewayError(res, style, 413, err.message);
        return;
      }
      const msg = err instanceof Error ? err.message : 'Failed to read request body';
      sendGatewayError(res, style, 400, msg);
      return;
    }

    const normalizedSubPath = normalizeChannelSubPath(channelId, rawSubPath);

    // Channel-scoped GET /models fallback when upstream proxy doesn't expose a listing route
    if (req.method.toUpperCase() === 'GET' && isModelsListSubPath(channelId, normalizedSubPath)) {
      await handleNativeChannelModelsList(req, res, channelId, normalizedSubPath, rawBody);
      return;
    }

    // For JSON bodies, resolve channel-scoped model alias ONLY within this channel (never cross-vendor)
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    let finalBody: Buffer | undefined;
    let finalSubPath = normalizedSubPath;

    if (channelId === 'gemini') {
      const rewritten = await rewriteGeminiModelPathIfNeeded(finalSubPath);
      if (rewritten.error) {
        sendGatewayError(res, style, 400, rewritten.error);
        return;
      }
      finalSubPath = rewritten.subPath;
    }

    if (contentType.includes('application/json') && rawBody.byteLength > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        sendGatewayError(res, style, 400, 'Malformed JSON request body.');
        return;
      }

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.model === 'string' && record.model.trim()) {
          const requestedModel = record.model.trim();
          const resolvedSameChannel = await registry.resolveModel(requestedModel, channelId);
          if (resolvedSameChannel) {
            if (resolvedSameChannel.entry.upstreamModelId !== requestedModel) {
              record.model = resolvedSameChannel.entry.upstreamModelId;
              finalBody = Buffer.from(JSON.stringify(record), 'utf8');
            }
          } else {
            // Check if the model belongs to a DIFFERENT channel — forbid implicit cross-vendor conversion
            const resolvedElsewhere = await registry.resolveModel(requestedModel);
            if (resolvedElsewhere && resolvedElsewhere.entry.channel !== channelId) {
              sendGatewayError(
                res,
                style,
                400,
                `Model "${requestedModel}" belongs to channel "${resolvedElsewhere.entry.channel}", not "${channelId}". Native endpoints do not perform cross-vendor translation.`,
              );
              return;
            }
          }
        }
      }
    }

    await forwardNativeRequest(req, res, channelId, finalSubPath, rawBody, {
      overrideBody: finalBody,
    });
  }

  async function rewriteGeminiModelPathIfNeeded(
    subPath: string,
  ): Promise<{ subPath: string; error?: string }> {
    const match = /^(\/v1(?:beta)?\/models\/)([^/:]+)(.*)$/.exec(subPath);
    if (!match) return { subPath };

    const [, prefix, rawModelSeg, suffix] = match;
    const decodedModel = decodeURIComponent(rawModelSeg);
    const sameChannel = await registry.resolveModel(decodedModel, 'gemini');
    if (sameChannel) {
      return {
        subPath: `${prefix}${encodeURIComponent(sameChannel.entry.upstreamModelId)}${suffix}`,
      };
    }
    const elsewhere = await registry.resolveModel(decodedModel);
    if (elsewhere && elsewhere.entry.channel !== 'gemini') {
      return {
        subPath,
        error: `Model "${decodedModel}" belongs to channel "${elsewhere.entry.channel}", not "gemini". Native endpoints do not perform cross-vendor translation.`,
      };
    }
    return { subPath };
  }

  async function handleNativeChannelModelsList(
    req: Request,
    res: FlushableResponse,
    channelId: ChannelId,
    subPath: string,
    rawBody: Buffer,
  ): Promise<void> {
    const style = errorStyleForChannel(channelId);
    const upstream = resolveChannelUpstream(channelId);
    const cfg = CHANNELS[channelId];

    // If channel actually exposes a live upstream listing endpoint (e.g. OpenAI), try proxying directly first
    if (upstream && cfg.discoveryEndpoint) {
      const rawUrl = req.originalUrl || req.url;
      const qIndex = rawUrl.indexOf('?');
      const rawSearch = qIndex >= 0 ? rawUrl.slice(qIndex) : '';
      const sanitizedSearch = channelId === 'gemini' ? stripKeyQueryParam(rawSearch) : rawSearch;
      const targetUrl = joinUpstreamUrl(upstream.baseUrl, subPath, sanitizedSearch);
      const headers = buildUpstreamHeaders(req.headers, channelId, upstream.apiKey, {
        'content-type': 'application/json',
      });

      try {
        const upstreamResp = await fetchImpl(targetUrl, {
          method: 'GET',
          headers,
        });
        if (upstreamResp.ok) {
          res.status(upstreamResp.status);
          copyUpstreamResponseHeaders(upstreamResp, res);
          const { controller, cleanup } = attachClientDisconnectController(res);
          try {
            await pipeRawUpstreamStream(upstreamResp.body, res, controller, { sendSseKeepalive: false });
          } finally {
            cleanup();
          }
          return;
        }
        if (upstreamResp.status !== 404 && upstreamResp.status !== 403 && upstreamResp.status !== 405) {
          res.status(upstreamResp.status);
          copyUpstreamResponseHeaders(upstreamResp, res);
          const { controller, cleanup } = attachClientDisconnectController(res);
          try {
            await pipeRawUpstreamStream(upstreamResp.body, res, controller, { sendSseKeepalive: false });
          } finally {
            cleanup();
          }
          return;
        }
      } catch {
        // Fall through to registry response for channels without live /models
      }
    }

    const snapshot = await registry.getSnapshot(false);
    const channelModels = snapshot.models.filter((m) => m.channel === channelId);
    if (snapshot.channels[channelId]?.status !== 'active') {
      sendGatewayError(
        res,
        style,
        503,
        snapshot.channels[channelId]?.error ?? `Channel "${channelId}" is unavailable.`,
      );
      return;
    }

    if (channelId === 'anthropic') {
      res.status(200).json({
        data: channelModels.map((m) => ({
          id: m.upstreamModelId,
          type: 'model',
          display_name: m.upstreamModelId,
          created_at: m.refreshedAt,
        })),
        has_more: false,
        first_id: channelModels[0]?.upstreamModelId ?? null,
        last_id: channelModels[channelModels.length - 1]?.upstreamModelId ?? null,
      });
      return;
    }

    if (channelId === 'gemini') {
      res.status(200).json({
        models: channelModels.map((m) => ({
          name: `models/${m.upstreamModelId}`,
          displayName: m.upstreamModelId,
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        })),
      });
      return;
    }

    if (channelId === 'typesafe') {
      res.status(200).json({
        models: channelModels.map((m) => ({
          id: m.upstreamModelId,
        })),
      });
      return;
    }

    res.status(200).json({
      object: 'list',
      data: channelModels.map((m) => ({
        id: m.upstreamModelId,
        object: 'model',
        created: m.created ?? Math.floor(Date.parse(m.refreshedAt) / 1000),
        owned_by: m.ownedBy,
      })),
    });
    void rawBody;
  }

  /**
   * POST /v1/chat/completions
   * - OpenAI / OpenRouter / Meta models -> native passthrough
   * - Anthropic / Gemini models -> strict plain-text conversion (new-api style)
   * - Typesafe -> explicit 400 error
   */
  async function handleOpenAIChatCompletions(req: Request, res: FlushableResponse): Promise<void> {
    const auth = validateGatewayAuth(req, {
      allowedSources: ['authorization'],
    });
    if (!auth.ok) {
      sendGatewayError(res, 'openai', auth.status ?? 401, auth.message ?? 'Unauthorized');
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendGatewayError(res, 'openai', 400, 'Request body must be a JSON object.');
      return;
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    if (!requestedModel) {
      sendGatewayError(res, 'openai', 400, 'Missing required "model" field.');
      return;
    }

    const resolved = await registry.resolveModel(requestedModel);
    if (!resolved) {
      sendGatewayError(
        res,
        'openai',
        404,
        `Model "${requestedModel}" was not found in any active channel even after refreshing the model registry.`,
      );
      return;
    }

    const { entry } = resolved;

    // Native OpenAI-compatible channels pass through untouched (preserving tools, multimodal, unknown fields, etc.)
    if (entry.channel === 'openai' || entry.channel === 'openrouter' || entry.channel === 'meta') {
      const payloadToForward =
        entry.upstreamModelId !== requestedModel
          ? { ...body, model: entry.upstreamModelId }
          : body;
      const serialized = Buffer.from(JSON.stringify(payloadToForward), 'utf8');
      await forwardNativeRequest(req, res, entry.channel, '/v1/chat/completions', serialized, {
        overrideBody: serialized,
        overrideContentType: 'application/json',
      });
      return;
    }

    if (entry.channel === 'typesafe') {
      sendGatewayError(
        res,
        'openai',
        400,
        `Model "${requestedModel}" belongs to Typesafe System One and does not support Chat Completions. Use the native endpoint /typesafe/v1/systemone.`,
      );
      return;
    }

    // Cross-vendor text conversion (Anthropic or Gemini)
    let normalized;
    try {
      normalized = validateAndNormalizePlainChat(body, entry.channel, requestedModel);
    } catch (err) {
      if (err instanceof ConversionRejectionError) {
        sendGatewayError(res, 'openai', err.status, err.message);
        return;
      }
      throw err;
    }

    const upstream = resolveChannelUpstream(entry.channel);
    if (!upstream) {
      sendGatewayError(
        res,
        'openai',
        503,
        `Channel "${entry.channel}" is not configured in Netlify runtime credentials.`,
      );
      return;
    }

    const { controller, cleanup } = attachClientDisconnectController(res);
    const connectTimer = setTimeout(() => {
      if (!res.headersSent) {
        controller.abort(new Error('Upstream connection timeout'));
      }
    }, UPSTREAM_CONNECT_TIMEOUT_MS);

    try {
      if (entry.channel === 'anthropic') {
        const anthropicBody = buildAnthropicRequestBody(normalized, entry.upstreamModelId);
        const url = joinUpstreamUrl(upstream.baseUrl, '/v1/messages');
        const upstreamHeaders = buildUpstreamHeaders(req.headers, 'anthropic', upstream.apiKey, {
          'content-type': 'application/json',
          accept: normalized.stream ? 'text/event-stream' : 'application/json',
        });

        const upstreamResp = await fetchImpl(url, {
          method: 'POST',
          headers: upstreamHeaders,
          body: JSON.stringify(anthropicBody),
          signal: controller.signal,
        });
        clearTimeout(connectTimer);

        if (!upstreamResp.ok) {
          const errText = await upstreamResp.text().catch(() => '');
          let msg = errText;
          try {
            const j = JSON.parse(errText) as { error?: { message?: string } };
            if (j?.error?.message) msg = j.error.message;
          } catch {
            // Keep raw text
          }
          sendGatewayError(
            res,
            'openai',
            upstreamResp.status,
            msg || `Upstream anthropic error (${upstreamResp.status})`,
          );
          return;
        }

        if (normalized.stream) {
          if (!upstreamResp.body) {
            sendGatewayError(res, 'openai', 502, 'Upstream anthropic returned an empty stream body.');
            return;
          }
          await streamAnthropicToOpenAISSE(
            upstreamResp.body,
            res,
            requestedModel,
            normalized.includeUsage,
            controller,
          );
          return;
        }

        const data = (await upstreamResp.json()) as Record<string, unknown>;
        res.status(200).json(convertAnthropicResponseToOpenAI(data, requestedModel));
        return;
      }

      if (entry.channel === 'gemini') {
        const geminiBody = buildGeminiRequestBody(normalized);
        const action = normalized.stream ? 'streamGenerateContent' : 'generateContent';
        const search = normalized.stream ? '?alt=sse' : '';
        const url = joinUpstreamUrl(
          upstream.baseUrl,
          `/v1beta/models/${encodeURIComponent(entry.upstreamModelId)}:${action}`,
          search,
        );
        const upstreamHeaders = buildUpstreamHeaders(req.headers, 'gemini', upstream.apiKey, {
          'content-type': 'application/json',
          accept: normalized.stream ? 'text/event-stream' : 'application/json',
        });

        const upstreamResp = await fetchImpl(url, {
          method: 'POST',
          headers: upstreamHeaders,
          body: JSON.stringify(geminiBody),
          signal: controller.signal,
        });
        clearTimeout(connectTimer);

        if (!upstreamResp.ok) {
          const errText = await upstreamResp.text().catch(() => '');
          let msg = errText;
          try {
            const j = JSON.parse(errText) as { error?: { message?: string } };
            if (j?.error?.message) msg = j.error.message;
          } catch {
            // Keep raw text
          }
          sendGatewayError(
            res,
            'openai',
            upstreamResp.status,
            msg || `Upstream gemini error (${upstreamResp.status})`,
          );
          return;
        }

        if (normalized.stream) {
          if (!upstreamResp.body) {
            sendGatewayError(res, 'openai', 502, 'Upstream gemini returned an empty stream body.');
            return;
          }
          await streamGeminiToOpenAISSE(
            upstreamResp.body,
            res,
            requestedModel,
            normalized.includeUsage,
            controller,
          );
          return;
        }

        const data = (await upstreamResp.json()) as Record<string, unknown>;
        res.status(200).json(convertGeminiResponseToOpenAI(data, requestedModel));
      }
    } catch (err) {
      clearTimeout(connectTimer);
      if (controller.signal.aborted || res.writableEnded || res.destroyed) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }
      const message = err instanceof Error ? err.message : 'Upstream conversion request failed';
      if (!res.headersSent) {
        sendGatewayError(res, 'openai', 502, message);
      } else {
        res.end();
      }
    } finally {
      clearTimeout(connectTimer);
      cleanup();
    }
  }

  /**
   * POST /v1/responses
   * Native passthrough for OpenAI models; explicit 400 error for cross-vendor models.
   */
  async function handleOpenAIResponses(req: Request, res: FlushableResponse): Promise<void> {
    const auth = validateGatewayAuth(req, {
      allowedSources: ['authorization'],
    });
    if (!auth.ok) {
      sendGatewayError(res, 'openai', auth.status ?? 401, auth.message ?? 'Unauthorized');
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendGatewayError(res, 'openai', 400, 'Request body must be a JSON object.');
      return;
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    if (!requestedModel) {
      sendGatewayError(res, 'openai', 400, 'Missing required "model" field.');
      return;
    }

    const resolved = await registry.resolveModel(requestedModel);
    if (!resolved) {
      sendGatewayError(
        res,
        'openai',
        404,
        `Model "${requestedModel}" was not found in any active channel even after refreshing the model registry.`,
      );
      return;
    }

    const { entry } = resolved;
    if (entry.channel !== 'openai') {
      const cfg = CHANNELS[entry.channel];
      sendGatewayError(
        res,
        'openai',
        400,
        `Cross-vendor /v1/responses translation is not supported for channel "${entry.channel}" (model "${requestedModel}"). Use an OpenAI model or call the channel's native endpoint (${cfg.nativePrefix}).`,
      );
      return;
    }

    const payloadToForward =
      entry.upstreamModelId !== requestedModel
        ? { ...body, model: entry.upstreamModelId }
        : body;
    const serialized = Buffer.from(JSON.stringify(payloadToForward), 'utf8');
    await forwardNativeRequest(req, res, 'openai', '/v1/responses', serialized, {
      overrideBody: serialized,
      overrideContentType: 'application/json',
    });
  }

  return {
    registry,
    handleHealthz,
    handleGetChannels,
    handleRefreshModels,
    handleListModels,
    handleNativeChannel,
    handleOpenAIChatCompletions,
    handleOpenAIResponses,
  };
}

export function normalizeChannelSubPath(channelId: ChannelId, rawSubPath: string): string {
  let clean = rawSubPath.startsWith('/') ? rawSubPath : `/${rawSubPath}`;
  if (clean.length > 1) {
    clean = clean.replace(/\/+$/, '');
  }

  if (channelId === 'openrouter') {
    if (clean === '/api/v1' || clean.startsWith('/api/v1/')) {
      clean = clean.slice(4); // '/api/v1/...' -> '/v1/...'
    }
    if (clean === '/chat/completions' || clean === '/models') {
      clean = `/v1${clean}`;
    }
  } else if (channelId === 'openai' || channelId === 'meta') {
    if (
      clean === '/chat/completions' ||
      clean === '/responses' ||
      clean === '/models' ||
      clean === '/embeddings' ||
      clean.startsWith('/images/') ||
      clean.startsWith('/audio/') ||
      clean.startsWith('/files')
    ) {
      clean = `/v1${clean}`;
    }
  } else if (channelId === 'anthropic') {
    if (clean === '/messages' || clean.startsWith('/messages/') || clean === '/models') {
      clean = `/v1${clean}`;
    }
  } else if (channelId === 'gemini') {
    if (clean === '/models' || clean.startsWith('/models/')) {
      clean = `/v1beta${clean}`;
    }
  } else if (channelId === 'typesafe') {
    if (clean === '/systemone' || clean === '/models') {
      clean = `/v1${clean}`;
    }
  }

  return clean;
}

function isModelsListSubPath(channelId: ChannelId, normalizedSubPath: string): boolean {
  if (channelId === 'gemini') {
    return normalizedSubPath === '/v1beta/models' || normalizedSubPath === '/v1/models';
  }
  return normalizedSubPath === '/v1/models';
}
