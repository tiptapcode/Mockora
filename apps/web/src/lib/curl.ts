/** U8: the environment variable the copied curl reads the token from. */
export const TOKEN_ENV = 'MOCKORA_TOKEN';

/** Build a paste-ready curl for testing a mock route. */
export function buildCurlCommand(opts: {
  method: string;
  url: string;
  body?: string;
  headers?: Record<string, string>;
  /** U8: add `Authorization: Bearer $MOCKORA_TOKEN`; the real key is never written out */
  auth?: boolean;
}) {
  const method = (opts.method || 'GET').toUpperCase();
  if (method === 'WS') {
    const wsUrl = opts.url.replace(/^http/i, 'ws');
    return `websocat '${wsUrl}'`;
  }

  const parts = [`curl -sS -i -X ${method}`];
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };

  const wantsBody = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (wantsBody && opts.body?.trim() && !headers['Content-Type'] && !headers['content-type']) {
    headers['Content-Type'] = 'application/json';
  }

  for (const [key, value] of Object.entries(headers)) {
    if (opts.auth && key.toLowerCase() === 'authorization') continue;
    parts.push(`-H ${shellQuote(`${key}: ${value}`)}`);
  }
  // double quotes so the shell fills in the token from the environment
  if (opts.auth) parts.push(`-H "Authorization: Bearer $${TOKEN_ENV}"`);

  if (wantsBody && opts.body?.trim()) {
    parts.push(`-d ${shellQuote(opts.body.trim())}`);
  }

  parts.push(shellQuote(opts.url));
  return parts.join(' \\\n  ');
}

export function joinUrl(base: string, path: string, prefix = '') {
  const b = base.replace(/\/$/, '');
  const pref = prefix
    ? prefix.startsWith('/')
      ? prefix.replace(/\/$/, '')
      : `/${prefix.replace(/\/$/, '')}`
    : '';
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${pref}${p}`;
}

export function studioOrigin() {
  if (typeof window === 'undefined') return 'http://127.0.0.1:3000';
  return window.location.origin;
}

function shellQuote(value: string) {
  if (/^[A-Za-z0-9_/:.-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}
