/**
 * M4 / §4.5 / M-T13 / D4: one redactor for the MCP server and the API.
 * No tool output, and no raw traffic read by a token caller, carries
 * Authorization, Cookie, Set-Cookie, tokens or secret-looking query params.
 * S-4: MCP body previews are capped at 2 KB.
 *
 * Runs in Node and the browser (no Buffer).
 */
import type { CassetteDocument } from './cassette.js';
import type { JournalEntry, VerifyResult } from './runtime-state.js';
export const REDACTED = '[redacted]';
export const PREVIEW_BYTES = 2048;
export const MAX_ROWS = 200;

const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-mockora-key|x-mockora-env-token|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token)$/i;
const SENSITIVE_HEADER_PART = /(token|secret|api[-_]?key|password|session)/i;
const SENSITIVE_QUERY = /^(token|access_token|id_token|refresh_token|api[-_]?key|apikey|key|secret|client_secret|password|passwd|pwd|sig|signature|x-amz-signature|x-amz-credential|auth|session|sessionid|code)$/i;
const SENSITIVE_PROP = /^(password|passphrase|secret|clientSecret|apiKey|api_key|token|accessToken|refreshToken|privateKey)$/i;

/** A value some layer already redacted (the runtime stores `[REDACTED]`). */
function marked(v: unknown) {
  if (typeof v !== 'string') return false;
  const lower = v.toLowerCase();
  // F2: an Authorization value captured as "<scheme> [redacted]" is already clean
  return lower === REDACTED || /^[a-z][a-z0-9._-]*\s+\[redacted\]$/.test(lower);
}

export function isSensitiveHeader(name: string) {
  if (/^x-mockora-session$/i.test(name)) return false; // replay epoch, not a secret
  return SENSITIVE_HEADER.test(name) || SENSITIVE_HEADER_PART.test(name);
}

/** Header map (Record) with sensitive values replaced. */
export function redactHeaders(headers: unknown): Record<string, unknown> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    out[k] = isSensitiveHeader(k) && !marked(v) ? REDACTED : v;
  }
  return out;
}

/**
 * F2: redact a captured header map at capture time. Same sensitive set as
 * `redactHeaders` plus the configured extras; an Authorization-style value
 * keeps its scheme ("Bearer [redacted]"), every other value becomes
 * "[redacted]". Arrays are redacted per value. Values already redacted stay.
 */
export function redactCapturedHeaders<V extends string | number | string[] | undefined>(
  headers: Record<string, V> | undefined,
  extra: readonly string[] = []
): Record<string, V | string | string[]> {
  const extras = new Set(extra.map((h) => h.trim().toLowerCase()).filter(Boolean));
  const out: Record<string, V | string | string[]> = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || !(isSensitiveHeader(k) || extras.has(k.toLowerCase()))) {
      out[k] = v as V;
      continue;
    }
    const keepScheme = /^(proxy-)?authorization$/i.test(k);
    const one = (value: unknown) => {
      const text = String(value);
      if (marked(text)) return text;
      const scheme = keepScheme ? /^([A-Za-z][A-Za-z0-9._-]*)\s+\S/.exec(text) : null;
      return scheme ? `${scheme[1]} ${REDACTED}` : REDACTED;
    };
    out[k] = Array.isArray(v) ? v.map(one) : one(v);
  }
  return out;
}

/** F2: blank the values of the named query parameters in a path (`?a=b&token=x`). */
export function redactQueryParamsIn(path: string, names: readonly string[]): string {
  const q = path.indexOf('?');
  if (q < 0 || names.length === 0) return path;
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const parts = path
    .slice(q + 1)
    .split('&')
    .map((p) => {
      const eq = p.indexOf('=');
      if (eq < 0) return p;
      const name = decodeURIComponentSafe(p.slice(0, eq)).toLowerCase();
      if (!wanted.has(name)) return p;
      return marked(decodeURIComponentSafe(p.slice(eq + 1))) ? p : `${p.slice(0, eq)}=${REDACTED}`;
    });
  return `${path.slice(0, q)}?${parts.join('&')}`;
}

/** Path + query with sensitive query values replaced. */
export function redactPath(path: unknown): string {
  if (typeof path !== 'string') return '';
  const q = path.indexOf('?');
  if (q < 0) return path;
  const base = path.slice(0, q);
  const parts = path
    .slice(q + 1)
    .split('&')
    .map((p) => {
      const eq = p.indexOf('=');
      const name = decodeURIComponentSafe(eq < 0 ? p : p.slice(0, eq));
      if (eq < 0 || !SENSITIVE_QUERY.test(name)) return p;
      return marked(decodeURIComponentSafe(p.slice(eq + 1))) ? p : `${p.slice(0, eq)}=${REDACTED}`;
    });
  return `${base}?${parts.join('&')}`;
}

/** Query object (parsed) with sensitive values replaced. */
export function redactQuery(query: unknown): Record<string, unknown> {
  if (!query || typeof query !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    out[k] = SENSITIVE_QUERY.test(k) && !marked(v) ? REDACTED : v;
  }
  return out;
}

/** A URL with userinfo and sensitive query values removed. */
export function redactUrl(url: unknown): string {
  if (typeof url !== 'string' || !url) return '';
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = REDACTED;
      u.password = '';
    }
    for (const k of [...u.searchParams.keys()]) if (SENSITIVE_QUERY.test(k)) u.searchParams.set(k, REDACTED);
    return u.toString();
  } catch {
    return redactPath(url);
  }
}

function decodeURIComponentSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Inline credentials inside text bodies. */
const INLINE = [
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi,
  /("(?:password|passwd|secret|client_secret|api_key|apiKey|access_token|refresh_token|token)"\s*:\s*")[^"]*(")/gi,
  /(\b(?:mkr|mkt|mke|mks)_)[A-Za-z0-9._-]{8,}/g
];

export function scrubText(text: string): string {
  let out = text;
  for (const rx of INLINE) {
    out = out.replace(rx, (_m, a: string, b?: string) => `${a}${REDACTED}${typeof b === 'string' ? b : ''}`);
  }
  return out;
}

export type Preview = { preview: string; bytes: number; truncated: boolean; encoding?: string };

/** S-4: a redacted, 2 KB-capped preview of any body. */
export function preview(body: unknown, opts: { encoding?: string } = {}): Preview | null {
  if (body === undefined || body === null || body === '') return null;
  if (opts.encoding === 'base64' && typeof body === 'string') {
    const bytes = Math.floor((body.length * 3) / 4);
    return { preview: `[binary body, ${bytes} bytes]`, bytes, truncated: false, encoding: 'base64' };
  }
  const text = typeof body === 'string' ? body : safeJson(body);
  const bytes = utf8Bytes(text);
  const clean = scrubText(text);
  const cut = capUtf8(clean, PREVIEW_BYTES);
  return { preview: cut.text, bytes, truncated: cut.truncated };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export function utf8Bytes(text: string) {
  return encoder.encode(text).length;
}

/** Cut `text` to at most `max` UTF-8 bytes without splitting a character. */
export function capUtf8(text: string, max: number): { text: string; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.length <= max) return { text, truncated: false };
  return { text: decoder.decode(bytes.subarray(0, max)).replace(/\uFFFD+$/, ''), truncated: true };
}

function safeJson(v: unknown) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * Definitions (environments, routes, exports): header lists `{key, value}`
 * and secret-named properties are redacted; everything else is kept.
 */
export function redactDefinition<T>(value: T): T {
  return walk(value) as T;
}

function walk(v: unknown): unknown {
  if (Array.isArray(v)) {
    return v.map((item) => {
      if (item && typeof item === 'object' && 'key' in item && 'value' in item) {
        const kv = item as { key: unknown; value: unknown };
        if (typeof kv.key === 'string' && isSensitiveHeader(kv.key)) return { ...kv, value: REDACTED };
      }
      return walk(item);
    });
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === 'string' && val && SENSITIVE_PROP.test(k)) out[k] = REDACTED;
      else if (k === 'cassetteTargetBaseUrl' || k === 'upstreamBaseUrl') out[k] = redactUrl(val) || val;
      else if (k === 'headers' && val && typeof val === 'object' && !Array.isArray(val)) out[k] = redactHeaders(val);
      else out[k] = walk(val);
    }
    return out;
  }
  return v;
}

/** True when an agent is about to write a redacted placeholder back. */
export function containsRedacted(value: unknown): boolean {
  if (typeof value === 'string') return value === REDACTED;
  if (Array.isArray(value)) return value.some(containsRedacted);
  if (value && typeof value === 'object') return Object.values(value).some(containsRedacted);
  return false;
}

/** Scrub inline credentials from a body of unknown shape (full length; no cap). */
function scrubBody(body: unknown, encoding?: string): unknown {
  if (encoding === 'base64') return body;
  if (typeof body === 'string') return scrubText(body);
  if (body && typeof body === 'object') {
    try {
      return JSON.parse(scrubText(JSON.stringify(redactDefinition(body))));
    } catch {
      return body;
    }
  }
  return body;
}

type LogLike = {
  path?: unknown;
  requestHeaders?: unknown;
  requestQuery?: unknown;
  requestBody?: unknown;
  responseHeaders?: unknown;
  responseBody?: unknown;
  upstream?: { body?: unknown } & Record<string, unknown>;
};

/** D4: a Studio request-log entry as a token caller may see it. */
export function redactLogEntry<T extends LogLike>(entry: T): T {
  return {
    ...entry,
    path: redactPath(entry.path),
    requestHeaders: redactHeaders(entry.requestHeaders),
    ...(entry.requestQuery !== undefined ? { requestQuery: redactQuery(entry.requestQuery) } : {}),
    ...(entry.requestBody !== undefined ? { requestBody: scrubBody(entry.requestBody) } : {}),
    responseHeaders: redactHeaders(entry.responseHeaders),
    ...(entry.responseBody !== undefined ? { responseBody: scrubBody(entry.responseBody) } : {}),
    ...(entry.upstream ? { upstream: { ...entry.upstream, body: scrubBody(entry.upstream.body) } } : {})
  };
}

/** D4: a journal entry (verify / list_requests) as a token caller may see it. */
export function redactJournalEntry(entry: JournalEntry): JournalEntry {
  return {
    ...entry,
    url: redactPath(entry.url),
    query: redactQuery(entry.query) as JournalEntry['query'],
    headers: redactHeaders(entry.headers) as JournalEntry['headers'],
    body: scrubBody(entry.body, entry.bodyEncoding) as string
  };
}

export function redactVerifyResult(result: VerifyResult): VerifyResult {
  return {
    ...result,
    matches: result.matches.map(redactJournalEntry),
    nearMisses: result.nearMisses.map((n) => ({ ...n, entry: redactJournalEntry(n.entry) }))
  };
}

/** D4: a cassette as a token caller may see it (bodies scrubbed, headers redacted). */
export function redactCassette(doc: CassetteDocument): CassetteDocument {
  return {
    ...doc,
    interactions: doc.interactions.map((i) => ({
      ...i,
      request: {
        ...i.request,
        path: redactPath(i.request.path),
        headers: redactHeaders(i.request.headers) as Record<string, string>
      },
      response: {
        ...i.response,
        headers: redactHeaders(i.response.headers) as Record<string, string[]>,
        body: scrubBody(i.response.body, i.response.bodyEncoding) as string
      }
    }))
  };
}

/** True when any string anywhere holds the redaction marker (PUT cassette guard). */
export function mentionsRedacted(value: unknown): boolean {
  // Only this redactor's lowercase marker: the runtime's own `[REDACTED]`
  // (SEC-3) is part of real recordings and uploads fine.
  if (typeof value === 'string') return value.includes(REDACTED);
  if (Array.isArray(value)) return value.some(mentionsRedacted);
  if (value && typeof value === 'object') return Object.values(value).some(mentionsRedacted);
  return false;
}
