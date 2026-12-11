import http from 'node:http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Config } from '@netlify/server';
import { sendGatewayError } from './auth.js';
import { CHANNELS, MAX_BODY_BYTES, type ChannelId } from './config.js';
import { createGatewayHandlers } from './proxy.js';

export interface CreateGatewayAppOptions {
  fetchImpl?: typeof fetch;
}

export function createGatewayApp(options: CreateGatewayAppOptions = {}): {
  app: Express;
  handlers: ReturnType<typeof createGatewayHandlers>;
} {
  const app = express();
  const handlers = createGatewayHandlers({ fetchImpl: options.fetchImpl });

  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // Basic CORS preflight support for browser playground / SillyTavern clients
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, x-api-key, x-goog-api-key, anthropic-version, anthropic-beta, x-stainless-os, x-stainless-lang',
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Unauthenticated health endpoint at root
  app.get('/healthz', (req, res) => {
    void handlers.handleHealthz(req, res);
  });

  // Gateway control-plane metadata endpoints (authenticated)
  app.get('/api/channels', (req, res) => {
    void handlers.handleGetChannels(req, res);
  });
  app.post('/api/models/refresh', (req, res) => {
    void handlers.handleRefreshModels(req, res);
  });

  // Native channel passthrough routes MUST be mounted BEFORE express.json()
  // so raw JSON fields, multipart boundaries, and binary uploads are never altered.
  for (const channelId of Object.keys(CHANNELS) as ChannelId[]) {
    const cfg = CHANNELS[channelId];
    const prefixes = [cfg.nativePrefix, cfg.nativeAliasPrefix];
    for (const prefix of prefixes) {
      app.all(`${prefix}/*subpath`, (req, res) => {
        const subPath = req.url.slice(prefix.length).split('?')[0] || '/';
        void handlers.handleNativeChannel(req, res, channelId, subPath);
      });
      app.all(prefix, (req, res) => {
        void handlers.handleNativeChannel(req, res, channelId, '/');
      });
    }
  }

  // Root-level native protocol entrypoints for Anthropic & Gemini SDKs
  app.all('/v1/messages', (req, res) => {
    void handlers.handleNativeChannel(req, res, 'anthropic', '/v1/messages');
  });
  app.all('/v1/messages/*subpath', (req, res) => {
    const subPath = req.url.split('?')[0] || '/v1/messages';
    void handlers.handleNativeChannel(req, res, 'anthropic', subPath);
  });
  app.all('/v1beta/*subpath', (req, res) => {
    const subPath = req.url.split('?')[0] || '/v1beta';
    void handlers.handleNativeChannel(req, res, 'gemini', subPath);
  });

  // JSON middleware scoped ONLY to OpenAI-compatible gateway routes (50MB limit)
  const json50mb = express.json({ limit: MAX_BODY_BYTES });

  app.get('/v1/models', (req, res) => {
    void handlers.handleListModels(req, res);
  });

  app.post('/v1/chat/completions', json50mb, (req, res) => {
    void handlers.handleOpenAIChatCompletions(req, res);
  });

  app.post('/v1/responses', json50mb, (req, res) => {
    void handlers.handleOpenAIResponses(req, res);
  });

  // Error middleware for express.json payload limits (413) & malformed JSON (400)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { status?: number; statusCode?: number; type?: string; message?: string };
    const status = e?.status ?? e?.statusCode ?? 500;
    if (e?.type === 'entity.too.large' || status === 413) {
      sendGatewayError(res, 'openai', 413, 'JSON payload exceeded the 50MB limit.');
      return;
    }
    if (e?.type === 'entity.parse.failed' || (err instanceof SyntaxError && status === 400)) {
      sendGatewayError(res, 'openai', 400, `Malformed JSON request body: ${e.message ?? 'parse error'}`);
      return;
    }
    sendGatewayError(res, 'openai', status, e?.message ?? 'Internal gateway error');
  });

  // Explicit 404 for unmatched API/gateway routes
  app.use((req: Request, res: Response) => {
    sendGatewayError(res, 'openai', 404, `No gateway route matched ${req.method} ${req.path}`);
  });

  return { app, handlers };
}

const { app } = createGatewayApp();
const server = http.createServer(app);

export const config: Config = {
  path: ['/*'],
};

export default server;
