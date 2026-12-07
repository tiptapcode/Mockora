import { parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';

class ScriptTimeoutError extends Error {
  constructor(message = 'Simulated network timeout') {
    super(message);
    this.name = 'ScriptTimeoutError';
  }
}

function createFaultHelpers() {
  return {
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10000))),
    timeout: async (opts) => {
      const afterMs = Math.min(opts?.afterMs ?? 0, 10000);
      if (afterMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, afterMs));
      }
      throw new ScriptTimeoutError();
    }
  };
}

async function run() {
  const { source, event, context, stream } = workerData;
  const normalized = String(source)
    .replace(/export\s+default\s+async\s+function\s+handler/, 'async function handler')
    .replace(/export\s+default\s+function\s+handler/, 'async function handler');

  const sandbox = {
    event,
    context: {
      environmentId: context.environmentId,
      routeId: context.routeId,
      upstreamResponse: context.upstreamResponse,
      faults: createFaultHelpers(),
      // SE-6: streaming handlers push events with send() and finish with end()
      ...(stream
        ? {
            send: (ev) => {
              const e = ev && typeof ev === 'object' ? ev : { data: ev };
              parentPort.postMessage({
                type: 'sse',
                event: {
                  event: e.event === undefined ? undefined : String(e.event),
                  id: e.id === undefined ? undefined : String(e.id),
                  retry: typeof e.retry === 'number' ? e.retry : undefined,
                  data: typeof e.data === 'string' ? e.data : JSON.stringify(e.data ?? '')
                }
              });
            },
            end: () => parentPort.postMessage({ type: 'end' })
          }
        : {})
    },
    handlerResult: undefined,
    console: {
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined
    },
    setTimeout,
    clearTimeout,
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    Error,
    Map,
    Set,
    URL,
    TextEncoder,
    TextDecoder
  };

  vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });

  const code = `${normalized}
; if (typeof handler !== 'function') throw new Error('Missing handler(event, context)');
handlerResult = handler(event, context);`;

  vm.runInContext(code, sandbox, { timeout: 1000, displayErrors: true });
  const result = await sandbox.handlerResult;
  // a streaming handler ends with end() (or the idle timeout), not by returning
  if (!stream) parentPort.postMessage({ ok: true, result });
}

run().catch((error) => {
  parentPort.postMessage({
    ok: false,
    error: {
      name: error?.name ?? 'Error',
      message: error?.message ?? String(error)
    }
  });
});
