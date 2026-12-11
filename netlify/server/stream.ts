import { once } from 'node:events';
import type { Response } from 'express';
import { SSE_KEEPALIVE_INTERVAL_MS } from './config.js';

export type FlushableResponse = Response & { flush?: () => void };

export function setSSEHeaders(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
}

export async function writeWithBackpressure(
  res: FlushableResponse,
  chunk: string | Uint8Array,
): Promise<boolean> {
  if (res.writableEnded || res.destroyed) {
    return false;
  }
  const canContinue = res.write(chunk);
  if (typeof res.flush === 'function') {
    res.flush();
  }
  if (!canContinue) {
    await once(res, 'drain');
  }
  return true;
}

/**
 * Attaches an AbortController that aborts only when the client prematurely closes
 * the response connection (`!res.writableFinished`), avoiding false positives when
 * the request body finishes reading normally.
 */
export function attachClientDisconnectController(res: Response): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished && !controller.signal.aborted) {
      controller.abort(new Error('Client disconnected'));
    }
  };
  res.on('close', onClose);
  return {
    controller,
    cleanup: () => {
      res.off('close', onClose);
    },
  };
}

/**
 * Streams a raw upstream Web ReadableStream directly to Express Response
 * without rewriting event frames or injecting `[DONE]`.
 */
export async function pipeRawUpstreamStream(
  upstreamBody: ReadableStream<Uint8Array> | null,
  res: FlushableResponse,
  controller: AbortController,
  options: { sendSseKeepalive?: boolean } = {},
): Promise<void> {
  if (!upstreamBody) {
    res.end();
    return;
  }

  res.flushHeaders();
  const reader = upstreamBody.getReader();
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  if (options.sendSseKeepalive) {
    keepaliveTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed || controller.signal.aborted) return;
      res.write(': keepalive\n\n');
      if (typeof res.flush === 'function') {
        res.flush();
      }
    }, SSE_KEEPALIVE_INTERVAL_MS);
  }

  try {
    while (true) {
      if (controller.signal.aborted || res.writableEnded || res.destroyed) {
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const ok = await writeWithBackpressure(res, value);
        if (!ok) break;
      }
    }
  } finally {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
    }
    try {
      await reader.cancel();
    } catch {
      // Ignore reader cancel errors on teardown
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

/**
 * Incrementally parses Server-Sent Events (`event:` + `data:` lines delimited by blank lines)
 * from an upstream UTF-8 byte stream.
 */
export async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const parseBlock = (block: string): { event?: string; data: string } | null => {
    const lines = block.split(/\r?\n/);
    let eventName: string | undefined;
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0 && !eventName) return null;
    return { event: eventName, data: dataLines.join('\n') };
  };

  try {
    while (true) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const normalized = buffer.replace(/\r\n/g, '\n');
      const parts = normalized.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        const parsed = parseBlock(part);
        if (parsed) yield parsed;
      }
    }

    buffer += decoder.decode();
    const tail = buffer.replace(/\r\n/g, '\n').trim();
    if (tail) {
      const parsed = parseBlock(tail);
      if (parsed) yield parsed;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel error
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock error
    }
  }
}
