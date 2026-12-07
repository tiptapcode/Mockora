import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export interface HandlerEvent {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
  body: unknown;
  params: Record<string, string>;
}

export interface UpstreamResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface HandlerResult {
  statusCode?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface FaultHelpers {
  delay: (ms: number) => Promise<void>;
  timeout: (opts?: { afterMs?: number }) => Promise<never>;
}

export interface HandlerContext {
  environmentId: string;
  routeId: string;
  upstreamResponse?: UpstreamResponse;
  faults: FaultHelpers;
}

export class ScriptTimeoutError extends Error {
  constructor(message = 'Simulated network timeout') {
    super(message);
    this.name = 'ScriptTimeoutError';
  }
}

const DEFAULT_TIMEOUT_MS = 5000;

function workerPath() {
  // Prefer sibling .mjs shipped next to compiled dist output
  const distSibling = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'script-worker.mjs'
  );
  return distSibling;
}

/**
 * Runs user handlers in a dedicated worker thread with a hard timeout.
 * No require/process/fs inside the worker sandbox.
 */
export async function executeHandler(
  source: string,
  event: HandlerEvent,
  context: Omit<HandlerContext, 'faults'>,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<HandlerResult> {
  return new Promise<HandlerResult>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(workerPath(), {
      workerData: {
        source,
        event,
        context
      }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(new ScriptTimeoutError(`Handler exceeded ${timeoutMs}ms`));
    }, timeoutMs);

    worker.on('message', (msg: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (!msg?.ok) {
        if (msg?.error?.name === 'ScriptTimeoutError') {
          reject(new ScriptTimeoutError(msg.error.message));
          return;
        }
        reject(new Error(msg?.error?.message ?? 'Handler failed'));
        return;
      }
      resolve((msg.result ?? {}) as HandlerResult);
    });

    worker.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    worker.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Script worker exited with code ${code}`));
    });
  });
}

export type StreamingSink = {
  /** Return false to stop the worker (stream closed). */
  send: (event: { event?: string; id?: string; retry?: number; data: string }) => boolean;
};

/**
 * SE-6: a streaming handler gets `context.send(event)` and `context.end()`.
 * The sandbox timeout applies per event (idle time between sends) and the
 * caller's stream cap to the whole stream. Resolves `'ended'` on end(),
 * rejects with ScriptTimeoutError when the handler goes quiet. The returned
 * `stop()` terminates the worker (client gone, stream dropped).
 */
export function executeStreamingHandler(
  source: string,
  event: HandlerEvent,
  context: Omit<HandlerContext, 'faults'>,
  sink: StreamingSink,
  idleTimeoutMs = DEFAULT_TIMEOUT_MS
): { done: Promise<'ended' | 'stopped'>; stop: () => void } {
  let stopFn: () => void = () => undefined;
  const done = new Promise<'ended' | 'stopped'>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(workerPath(), {
      workerData: { source, event, context, stream: true }
    });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    let timer = setTimeout(() => undefined, 0);
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => finish(() => reject(new ScriptTimeoutError(`Streaming handler idle for more than ${idleTimeoutMs}ms`))),
        idleTimeoutMs
      );
    };
    arm();
    stopFn = () => finish(() => resolve('stopped'));
    worker.on('message', (msg: any) => {
      if (settled) return;
      if (msg?.type === 'sse') {
        arm();
        if (!sink.send(msg.event ?? { data: '' })) finish(() => resolve('stopped'));
        return;
      }
      if (msg?.type === 'end') {
        finish(() => resolve('ended'));
        return;
      }
      if (msg && msg.ok === false) {
        finish(() =>
          reject(
            msg?.error?.name === 'ScriptTimeoutError'
              ? new ScriptTimeoutError(msg.error.message)
              : new Error(msg?.error?.message ?? 'Handler failed')
          )
        );
      }
    });
    worker.on('error', (error) => finish(() => reject(error)));
    worker.on('exit', (code) => {
      // A handler that returns without end() is a hung stream: the idle
      // timer closes it (E6). A crash is an error at once.
      if (code !== 0) finish(() => reject(new Error(`Script worker exited with code ${code}`)));
    });
  });
  return { done, stop: () => stopFn() };
}
