import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { GATEWAY_API_KEY, type ChannelId } from './config.js';

export type ErrorStyle = 'openai' | 'anthropic' | 'gemini';

export interface AuthValidationResult {
  ok: boolean;
  status?: number;
  message?: string;
}

function timingSafeMatch(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function headerValue(req: Request, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    const joined = raw.map((v) => v.trim()).filter(Boolean);
    return joined[0];
  }
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function extractRequestCredentials(
  req: Request,
  options: { allowQueryKey?: boolean } = {},
): { tokens: Array<{ source: string; value: string }>; invalidBearerFormat: boolean } {
  const tokens: Array<{ source: string; value: string }> = [];
  let invalidBearerFormat = false;

  const authHeader = headerValue(req, 'authorization');
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match && match[1].trim()) {
      tokens.push({ source: 'authorization', value: match[1].trim() });
    } else {
      invalidBearerFormat = true;
    }
  }

  const xApiKey = headerValue(req, 'x-api-key');
  if (xApiKey !== undefined) {
    tokens.push({ source: 'x-api-key', value: xApiKey });
  }

  const xGoogApiKey = headerValue(req, 'x-goog-api-key');
  if (xGoogApiKey !== undefined) {
    tokens.push({ source: 'x-goog-api-key', value: xGoogApiKey });
  }

  if (options.allowQueryKey) {
    const rawQueryKey = req.query.key;
    const queryKey =
      typeof rawQueryKey === 'string'
        ? rawQueryKey.trim()
        : Array.isArray(rawQueryKey) && typeof rawQueryKey[0] === 'string'
          ? rawQueryKey[0].trim()
          : undefined;
    if (queryKey) {
      tokens.push({ source: 'query:key', value: queryKey });
    }
  }

  return { tokens, invalidBearerFormat };
}

export function validateGatewayAuth(
  req: Request,
  options: {
    allowedSources?: Array<'authorization' | 'x-api-key' | 'x-goog-api-key' | 'query:key'>;
    allowQueryKey?: boolean;
  } = {},
): AuthValidationResult {
  const { tokens, invalidBearerFormat } = extractRequestCredentials(req, {
    allowQueryKey: options.allowQueryKey ?? false,
  });

  if (invalidBearerFormat) {
    return {
      ok: false,
      status: 401,
      message: 'Invalid Authorization header format. Expected "Authorization: Bearer <api_key>".',
    };
  }

  if (tokens.length === 0) {
    return {
      ok: false,
      status: 401,
      message: 'Missing gateway API key.',
    };
  }

  // Reject if multiple credentials are provided and do not match one another
  const uniqueValues = new Set(tokens.map((t) => t.value));
  if (uniqueValues.size > 1) {
    return {
      ok: false,
      status: 401,
      message: 'Conflicting API key credentials provided across headers or query parameters.',
    };
  }

  if (options.allowedSources && options.allowedSources.length > 0) {
    const hasAllowed = tokens.some((t) =>
      options.allowedSources!.includes(t.source as 'authorization' | 'x-api-key' | 'x-goog-api-key' | 'query:key'),
    );
    if (!hasAllowed) {
      return {
        ok: false,
        status: 401,
        message: `Unsupported credential header for this endpoint. Accepted: ${options.allowedSources.join(', ')}.`,
      };
    }
  }

  const candidate = tokens[0].value;
  if (!timingSafeMatch(candidate, GATEWAY_API_KEY)) {
    return {
      ok: false,
      status: 401,
      message: 'Invalid gateway API key.',
    };
  }

  return { ok: true };
}

export function formatGatewayError(style: ErrorStyle, status: number, message: string): Record<string, unknown> {
  if (style === 'anthropic') {
    const type =
      status === 401
        ? 'authentication_error'
        : status === 404
          ? 'not_found_error'
          : status === 413
            ? 'request_too_large'
            : status >= 500
              ? 'api_error'
              : 'invalid_request_error';
    return {
      type: 'error',
      error: {
        type,
        message,
      },
    };
  }

  if (style === 'gemini') {
    const grpcStatus =
      status === 401
        ? 'UNAUTHENTICATED'
        : status === 404
          ? 'NOT_FOUND'
          : status === 413
            ? 'RESOURCE_EXHAUSTED'
            : status >= 500
              ? 'INTERNAL'
              : 'INVALID_ARGUMENT';
    return {
      error: {
        code: status,
        message,
        status: grpcStatus,
      },
    };
  }

  return {
    error: {
      message,
      type: 'proxy_error',
    },
  };
}

export function sendGatewayError(
  res: Response,
  style: ErrorStyle,
  status: number,
  message: string,
): void {
  if (res.headersSent) return;
  res.status(status).json(formatGatewayError(style, status, message));
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const CLIENT_CREDENTIAL_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
]);

/**
 * Copies safe client headers (e.g. content-type, accept, anthropic-version, anthropic-beta, etc.),
 * removes hop-by-hop headers and client gateway credentials, and injects upstream channel auth.
 */
export function buildUpstreamHeaders(
  incomingHeaders: Request['headers'],
  channelId: ChannelId,
  upstreamApiKey: string,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [rawKey, rawVal] of Object.entries(incomingHeaders)) {
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key)) continue;
    if (CLIENT_CREDENTIAL_HEADERS.has(key)) continue;
    // Strip proxy/CDN forwarding headers that could confuse upstream
    if (key === 'accept-encoding' || key.startsWith('x-forwarded-') || key === 'x-nf-client-connection-ip') {
      continue;
    }
    if (typeof rawVal === 'string') {
      out[key] = rawVal;
    } else if (Array.isArray(rawVal) && rawVal.length > 0) {
      out[key] = rawVal.join(', ');
    }
  }

  // Inject upstream Netlify AI Gateway credentials
  if (channelId === 'anthropic') {
    out['authorization'] = `Bearer ${upstreamApiKey}`;
    out['x-api-key'] = upstreamApiKey;
    if (!out['anthropic-version']) {
      out['anthropic-version'] = '2023-06-01';
    }
  } else if (channelId === 'gemini') {
    out['x-goog-api-key'] = upstreamApiKey;
  } else {
    out['authorization'] = `Bearer ${upstreamApiKey}`;
  }

  for (const [k, v] of Object.entries(overrides)) {
    out[k.toLowerCase()] = v;
  }

  return out;
}

export function stripKeyQueryParam(rawSearch: string): string {
  if (!rawSearch) return '';
  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  params.delete('key');
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}
