/**
 * Normalize handler source the same way the runtime worker does before VM eval.
 * @see packages/runtime/src/script-worker.mjs
 */
export function normalizeHandlerSource(source: string): string {
  return String(source)
    .replace(
      /export\s+default\s+async\s+function\s+handler/,
      'async function handler'
    )
    .replace(/export\s+default\s+function\s+handler/, 'async function handler');
}

export type ScriptValidateResult =
  | { ok: true }
  | { ok: false; message: string };

const HANDLER_DECL =
  /\b(?:async\s+)?function\s+handler\b|\bhandler\s*=\s*(?:async\s*)?(?:\(|function\b)/;

/**
 * Syntax-only check for Mockora Lambda / forward-mutate handlers.
 * Does not execute user code — parse via `new Function` after normalizing
 * `export default` the same way the sandbox worker does.
 */
export function validateHandlerScript(source: string): ScriptValidateResult {
  const trimmed = String(source ?? '').trim();
  if (!trimmed) {
    return { ok: false, message: 'Handler script is empty' };
  }

  const normalized = normalizeHandlerSource(trimmed);
  if (!HANDLER_DECL.test(normalized)) {
    return {
      ok: false,
      message: 'Missing handler(event, context)'
    };
  }

  try {
    // Parse only — never invoke handler.
    // eslint-disable-next-line no-new-func -- intentional syntax check
    new Function(`${normalized}\n;void handler;`);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err)
    };
  }
}
