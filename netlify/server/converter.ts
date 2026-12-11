import crypto from 'node:crypto';
import { SSE_KEEPALIVE_INTERVAL_MS, type ChannelId } from './config.js';
import type { FlushableResponse } from './stream.js';
import { iterateSseEvents, setSSEHeaders, writeWithBackpressure } from './stream.js';

export class ConversionRejectionError extends Error {
  public readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ConversionRejectionError';
    this.status = status;
  }
}

const SUPPORTED_CHAT_FIELDS = new Set([
  'model',
  'messages',
  'max_tokens',
  'max_completion_tokens',
  'temperature',
  'top_p',
  'stop',
  'stream',
  'stream_options',
  'user',
  'n',
]);

export interface NormalizedPlainChatRequest {
  externalModel: string;
  systemText: string;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stopSequences?: string[];
  stream: boolean;
  includeUsage: boolean;
}

function nativeHintForChannel(channel: ChannelId): string {
  if (channel === 'anthropic') return '/anthropic/v1/messages';
  if (channel === 'gemini') return '/gemini/v1beta/models/<model>:generateContent';
  return `/native/${channel}`;
}

export function validateAndNormalizePlainChat(
  body: unknown,
  channel: ChannelId,
  externalModel: string,
): NormalizedPlainChatRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ConversionRejectionError('Request body must be a JSON object.');
  }

  const req = body as Record<string, unknown>;
  const hint = nativeHintForChannel(channel);

  // Reject tool definitions, multimodal inputs, and unmappable OpenAI parameters explicitly
  if (req.tools !== undefined || req.tool_choice !== undefined || req.functions !== undefined || req.function_call !== undefined || req.parallel_tool_calls !== undefined) {
    throw new ConversionRejectionError(
      `Cross-vendor OpenAI conversion only supports plain text chat. Tool calling is not supported here; use the native channel endpoint (${hint}).`,
    );
  }
  if (req.audio !== undefined) {
    throw new ConversionRejectionError(
      `Audio parameters are not supported in cross-vendor text conversion; use the native channel endpoint (${hint}).`,
    );
  }
  if (req.modalities !== undefined) {
    const mods = Array.isArray(req.modalities) ? req.modalities : [];
    if (mods.some((m) => m !== 'text')) {
      throw new ConversionRejectionError(
        `Non-text modalities are not supported in cross-vendor text conversion; use the native channel endpoint (${hint}).`,
      );
    }
  }
  if (req.response_format !== undefined) {
    const rf = req.response_format as Record<string, unknown> | null;
    if (!rf || rf.type !== 'text') {
      throw new ConversionRejectionError(
        `Structured response_format is not supported in cross-vendor text conversion; use the native channel endpoint (${hint}).`,
      );
    }
  }
  if (req.n !== undefined && req.n !== 1) {
    throw new ConversionRejectionError(
      `Cross-vendor conversion only supports n=1 (received n=${String(req.n)}); use the native channel endpoint (${hint}).`,
    );
  }

  for (const key of Object.keys(req)) {
    if (!SUPPORTED_CHAT_FIELDS.has(key)) {
      throw new ConversionRejectionError(
        `Unsupported or unmappable parameter "${key}" in cross-vendor text conversion; use the native channel endpoint (${hint}) to preserve all native fields.`,
      );
    }
  }

  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    throw new ConversionRejectionError('"messages" must be a non-empty array.');
  }

  const systemParts: string[] = [];
  const conversation: Array<{ role: 'user' | 'assistant'; text: string }> = [];

  for (let i = 0; i < req.messages.length; i += 1) {
    const rawMsg = req.messages[i];
    if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) {
      throw new ConversionRejectionError(`messages[${i}] must be an object.`);
    }
    const msg = rawMsg as Record<string, unknown>;

    if (msg.tool_calls !== undefined || msg.tool_call_id !== undefined || msg.function_call !== undefined) {
      throw new ConversionRejectionError(
        `Tool/function call messages are not supported in cross-vendor text conversion; use the native channel endpoint (${hint}).`,
      );
    }

    const role = msg.role;
    if (role === 'tool' || role === 'function') {
      throw new ConversionRejectionError(
        `Role "${role}" is not supported in cross-vendor text conversion; use the native channel endpoint (${hint}).`,
      );
    }
    if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant') {
      throw new ConversionRejectionError(
        `Unsupported message role "${String(role)}" in cross-vendor text conversion; use the native channel endpoint (${hint}).`,
      );
    }

    const extractedText = extractPlainTextContent(msg.content, i, hint);

    if (role === 'system' || role === 'developer') {
      if (extractedText) systemParts.push(extractedText);
    } else {
      conversation.push({ role, text: extractedText });
    }
  }

  if (conversation.length === 0) {
    throw new ConversionRejectionError('At least one user or assistant message is required.');
  }

  const maxTokensRaw = req.max_completion_tokens ?? req.max_tokens;
  let maxTokens: number | undefined;
  if (maxTokensRaw !== undefined) {
    if (typeof maxTokensRaw !== 'number' || !Number.isFinite(maxTokensRaw) || maxTokensRaw <= 0) {
      throw new ConversionRejectionError('"max_tokens" / "max_completion_tokens" must be a positive number.');
    }
    maxTokens = Math.floor(maxTokensRaw);
  }

  let temperature: number | undefined;
  if (req.temperature !== undefined) {
    if (typeof req.temperature !== 'number' || !Number.isFinite(req.temperature)) {
      throw new ConversionRejectionError('"temperature" must be a finite number.');
    }
    temperature = req.temperature;
  }

  let topP: number | undefined;
  if (req.top_p !== undefined) {
    if (typeof req.top_p !== 'number' || !Number.isFinite(req.top_p)) {
      throw new ConversionRejectionError('"top_p" must be a finite number.');
    }
    topP = req.top_p;
  }

  let stopSequences: string[] | undefined;
  if (req.stop !== undefined && req.stop !== null) {
    if (typeof req.stop === 'string') {
      stopSequences = [req.stop];
    } else if (Array.isArray(req.stop) && req.stop.every((s) => typeof s === 'string')) {
      stopSequences = req.stop;
    } else {
      throw new ConversionRejectionError('"stop" must be a string or an array of strings.');
    }
  }

  const stream = req.stream === true;
  const streamOpts =
    req.stream_options && typeof req.stream_options === 'object'
      ? (req.stream_options as Record<string, unknown>)
      : null;
  const includeUsage = streamOpts?.include_usage === true;

  return {
    externalModel,
    systemText: systemParts.join('\n\n'),
    messages: conversation,
    maxTokens,
    temperature,
    topP,
    stopSequences,
    stream,
    includeUsage,
  };
}

function extractPlainTextContent(content: unknown, index: number, hint: string): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') {
        throw new ConversionRejectionError(`messages[${index}].content contains an invalid block.`);
      }
      const rec = part as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') {
        chunks.push(rec.text);
      } else {
        throw new ConversionRejectionError(
          `Content block type "${String(rec.type)}" (images, audio, files, etc.) is not supported in cross-vendor text conversion; use the native channel endpoint (${hint}).`,
        );
      }
    }
    return chunks.join('');
  }
  if (content === null || content === undefined) {
    return '';
  }
  throw new ConversionRejectionError(`messages[${index}].content must be a string or an array of text blocks.`);
}

// ============================================================================
// Anthropic Messages Conversion
// ============================================================================

export function buildAnthropicRequestBody(
  normalized: NormalizedPlainChatRequest,
  upstreamModelId: string,
): Record<string, unknown> {
  // Anthropic requires alternating user/assistant turns and prefers starting with user
  const mergedMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const m of normalized.messages) {
    const prev = mergedMessages[mergedMessages.length - 1];
    if (prev && prev.role === m.role) {
      prev.content = `${prev.content}\n\n${m.text}`;
    } else {
      mergedMessages.push({ role: m.role, content: m.text });
    }
  }
  if (mergedMessages[0]?.role === 'assistant') {
    mergedMessages.unshift({ role: 'user', content: 'Continue.' });
  }

  const payload: Record<string, unknown> = {
    model: upstreamModelId,
    max_tokens: normalized.maxTokens ?? 4096,
    messages: mergedMessages,
    stream: normalized.stream,
  };

  if (normalized.systemText) {
    payload.system = normalized.systemText;
  }
  if (normalized.temperature !== undefined) {
    payload.temperature = normalized.temperature;
  }
  if (normalized.topP !== undefined) {
    payload.top_p = normalized.topP;
  }
  if (normalized.stopSequences && normalized.stopSequences.length > 0) {
    payload.stop_sequences = normalized.stopSequences;
  }

  return payload;
}

export function mapAnthropicStopReason(stopReason: unknown): string | null {
  if (stopReason === null || stopReason === undefined) return null;
  switch (stopReason) {
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'refusal':
      return 'content_filter';
    case 'tool_use':
      return 'tool_calls';
    default:
      return 'stop';
  }
}

export function convertAnthropicResponseToOpenAI(
  anthropicData: Record<string, unknown>,
  externalModel: string,
): Record<string, unknown> {
  const blocks = Array.isArray(anthropicData.content) ? anthropicData.content : [];
  const text = blocks
    .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text'))
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .join('');

  const usageRaw =
    anthropicData.usage && typeof anthropicData.usage === 'object'
      ? (anthropicData.usage as Record<string, unknown>)
      : {};
  const promptTokens = typeof usageRaw.input_tokens === 'number' ? usageRaw.input_tokens : 0;
  const completionTokens = typeof usageRaw.output_tokens === 'number' ? usageRaw.output_tokens : 0;

  return {
    id: typeof anthropicData.id === 'string' ? anthropicData.id : `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: externalModel,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text,
        },
        finish_reason: mapAnthropicStopReason(anthropicData.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export async function streamAnthropicToOpenAISSE(
  upstreamBody: ReadableStream<Uint8Array>,
  res: FlushableResponse,
  externalModel: string,
  includeUsage: boolean,
  controller: AbortController,
): Promise<void> {
  setSSEHeaders(res);
  res.flushHeaders();

  const completionId = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let finishReason: string | null = null;
  let streamErrored = false;

  const keepalive = setInterval(() => {
    if (!res.writableEnded && !res.destroyed && !controller.signal.aborted) {
      res.write(': keepalive\n\n');
      res.flush?.();
    }
  }, SSE_KEEPALIVE_INTERVAL_MS);

  const emitChunk = async (delta: Record<string, unknown>, reason: string | null, usage?: Record<string, number>) => {
    const chunk: Record<string, unknown> = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: externalModel,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: reason,
        },
      ],
    };
    if (usage) chunk.usage = usage;
    await writeWithBackpressure(res, `data: ${JSON.stringify(chunk)}\n\n`);
  };

  try {
    for await (const sse of iterateSseEvents(upstreamBody, controller.signal)) {
      if (controller.signal.aborted || res.writableEnded || res.destroyed) break;
      if (!sse.data || sse.data === '[DONE]') continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(sse.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const type = (typeof parsed.type === 'string' ? parsed.type : sse.event) ?? '';

      if (type === 'error') {
        streamErrored = true;
        const errObj =
          parsed.error && typeof parsed.error === 'object'
            ? (parsed.error as Record<string, unknown>)
            : { message: 'Upstream Anthropic stream error', type: 'proxy_error' };
        await writeWithBackpressure(
          res,
          `event: error\ndata: ${JSON.stringify({ error: { message: String(errObj.message ?? 'Stream error'), type: 'proxy_error' } })}\n\n`,
        );
        break;
      }

      if (type === 'message_start') {
        const msg = parsed.message as Record<string, unknown> | undefined;
        const usage = msg?.usage as Record<string, unknown> | undefined;
        if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens;
        if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
        if (!sentRole) {
          sentRole = true;
          await emitChunk({ role: 'assistant', content: '' }, null);
        }
      } else if (type === 'content_block_delta') {
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          if (!sentRole) {
            sentRole = true;
            await emitChunk({ role: 'assistant', content: '' }, null);
          }
          if (delta.text.length > 0) {
            await emitChunk({ content: delta.text }, null);
          }
        }
      } else if (type === 'message_delta') {
        const delta = parsed.delta as Record<string, unknown> | undefined;
        const usage = parsed.usage as Record<string, unknown> | undefined;
        if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
        if (delta?.stop_reason !== undefined) {
          finishReason = mapAnthropicStopReason(delta.stop_reason);
        }
      } else if (type === 'message_stop') {
        break;
      }
    }

    if (!streamErrored && !controller.signal.aborted && !res.writableEnded) {
      if (!sentRole) {
        await emitChunk({ role: 'assistant', content: '' }, null);
      }
      await emitChunk({}, finishReason ?? 'stop');
      if (includeUsage) {
        await writeWithBackpressure(
          res,
          `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: externalModel,
            choices: [],
            usage: {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
            },
          })}\n\n`,
        );
      }
      await writeWithBackpressure(res, 'data: [DONE]\n\n');
    }
  } finally {
    clearInterval(keepalive);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

// ============================================================================
// Google Gemini GenerateContent Conversion
// ============================================================================

export function buildGeminiRequestBody(normalized: NormalizedPlainChatRequest): Record<string, unknown> {
  const contents = normalized.messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.text }],
  }));

  const payload: Record<string, unknown> = {
    contents,
  };

  if (normalized.systemText) {
    payload.systemInstruction = {
      parts: [{ text: normalized.systemText }],
    };
  }

  const generationConfig: Record<string, unknown> = {};
  if (normalized.maxTokens !== undefined) generationConfig.maxOutputTokens = normalized.maxTokens;
  if (normalized.temperature !== undefined) generationConfig.temperature = normalized.temperature;
  if (normalized.topP !== undefined) generationConfig.topP = normalized.topP;
  if (normalized.stopSequences && normalized.stopSequences.length > 0) {
    generationConfig.stopSequences = normalized.stopSequences;
  }
  if (Object.keys(generationConfig).length > 0) {
    payload.generationConfig = generationConfig;
  }

  return payload;
}

export function mapGeminiFinishReason(reason: unknown): string | null {
  if (reason === null || reason === undefined) return null;
  switch (reason) {
    case 'STOP':
    case 'FINISH_REASON_UNSPECIFIED':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'LANGUAGE':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'IMAGE_SAFETY':
      return 'content_filter';
    default:
      return 'stop';
  }
}

export function convertGeminiResponseToOpenAI(
  geminiData: Record<string, unknown>,
  externalModel: string,
): Record<string, unknown> {
  const candidates = Array.isArray(geminiData.candidates) ? geminiData.candidates : [];
  const first = (candidates[0] && typeof candidates[0] === 'object' ? candidates[0] : {}) as Record<string, unknown>;
  const content = (first.content && typeof first.content === 'object' ? first.content : {}) as Record<string, unknown>;
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const text = parts
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('');

  const usageMeta = (geminiData.usageMetadata && typeof geminiData.usageMetadata === 'object'
    ? geminiData.usageMetadata
    : {}) as Record<string, unknown>;
  const promptTokens = typeof usageMeta.promptTokenCount === 'number' ? usageMeta.promptTokenCount : 0;
  const completionTokens = typeof usageMeta.candidatesTokenCount === 'number' ? usageMeta.candidatesTokenCount : 0;
  const totalTokens =
    typeof usageMeta.totalTokenCount === 'number'
      ? usageMeta.totalTokenCount
      : promptTokens + completionTokens;

  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: externalModel,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text,
        },
        finish_reason: mapGeminiFinishReason(first.finishReason),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    },
  };
}

export async function streamGeminiToOpenAISSE(
  upstreamBody: ReadableStream<Uint8Array>,
  res: FlushableResponse,
  externalModel: string,
  includeUsage: boolean,
  controller: AbortController,
): Promise<void> {
  setSSEHeaders(res);
  res.flushHeaders();

  const completionId = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let finishReason: string | null = null;
  let streamErrored = false;

  const keepalive = setInterval(() => {
    if (!res.writableEnded && !res.destroyed && !controller.signal.aborted) {
      res.write(': keepalive\n\n');
      res.flush?.();
    }
  }, SSE_KEEPALIVE_INTERVAL_MS);

  const emitChunk = async (delta: Record<string, unknown>, reason: string | null) => {
    const chunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: externalModel,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: reason,
        },
      ],
    };
    await writeWithBackpressure(res, `data: ${JSON.stringify(chunk)}\n\n`);
  };

  try {
    for await (const sse of iterateSseEvents(upstreamBody, controller.signal)) {
      if (controller.signal.aborted || res.writableEnded || res.destroyed) break;
      if (!sse.data || sse.data === '[DONE]') continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(sse.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed.error && typeof parsed.error === 'object') {
        streamErrored = true;
        const errObj = parsed.error as Record<string, unknown>;
        await writeWithBackpressure(
          res,
          `event: error\ndata: ${JSON.stringify({ error: { message: String(errObj.message ?? 'Gemini stream error'), type: 'proxy_error' } })}\n\n`,
        );
        break;
      }

      if (parsed.usageMetadata && typeof parsed.usageMetadata === 'object') {
        const u = parsed.usageMetadata as Record<string, unknown>;
        if (typeof u.promptTokenCount === 'number') promptTokens = u.promptTokenCount;
        if (typeof u.candidatesTokenCount === 'number') completionTokens = u.candidatesTokenCount;
        if (typeof u.totalTokenCount === 'number') totalTokens = u.totalTokenCount;
      }

      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
      const first = (candidates[0] && typeof candidates[0] === 'object' ? candidates[0] : null) as Record<string, unknown> | null;
      if (first) {
        const content = (first.content && typeof first.content === 'object' ? first.content : null) as Record<string, unknown> | null;
        const parts = Array.isArray(content?.parts) ? content.parts : [];
        const text = parts
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
          .map((p) => (typeof p.text === 'string' ? p.text : ''))
          .join('');

        if (!sentRole) {
          sentRole = true;
          await emitChunk({ role: 'assistant', content: '' }, null);
        }
        if (text.length > 0) {
          await emitChunk({ content: text }, null);
        }
        if (first.finishReason !== undefined && first.finishReason !== null) {
          finishReason = mapGeminiFinishReason(first.finishReason);
        }
      }
    }

    if (!streamErrored && !controller.signal.aborted && !res.writableEnded) {
      if (!sentRole) {
        await emitChunk({ role: 'assistant', content: '' }, null);
      }
      await emitChunk({}, finishReason ?? 'stop');
      if (includeUsage) {
        const finalTotal = totalTokens || promptTokens + completionTokens;
        await writeWithBackpressure(
          res,
          `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: externalModel,
            choices: [],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: finalTotal,
            },
          })}\n\n`,
        );
      }
      await writeWithBackpressure(res, 'data: [DONE]\n\n');
    }
  } finally {
    clearInterval(keepalive);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}
