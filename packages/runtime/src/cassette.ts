import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  CAPTURED_REQUEST_HEADERS,
  DEFAULT_REDACTED_REQUEST_HEADERS,
  REDACTED,
  type CassetteDocument,
  type CassetteInteraction,
  type CassetteMatchMode,
  type CassetteResponseCapture
} from '@mockora/shared';

/** H-5: fixed hash for an empty body; a non-empty body never produces it. */
export const EMPTY_BODY_HASH = 'empty';

export type RedactionConfig = {
  /** Extra request header names to redact (SEC-3 configurable list). */
  requestHeaders?: string[];
  /** Extra response header names to redact. Set-Cookie is always redacted. */
  responseHeaders?: string[];
  /** Extra query params to redact (on top of token, api_key, access_token). */
  queryParams?: string[];
};

function digest(data: Buffer | string, key?: string) {
  return key
    ? `hmac-sha256:${createHmac('sha256', key).update(data).digest('hex')}`
    : `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** A number with more digits than a double holds would change if re-serialized. */
function hasUnsafeNumber(text: string) {
  return /(^|[^\w."\\])-?\d{16,}/.test(text) || /\d\.\d{17,}/.test(text);
}

function mediaType(contentType: string | undefined) {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase();
}

function boundaryOf(contentType: string | undefined) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  return m ? (m[1] ?? m[2] ?? '').trim() : '';
}

/** H-2: per-part hash for multipart; the random boundary is not hashed. */
function multipartCanonical(raw: Buffer, boundary: string): string | null {
  if (!boundary) return null;
  const delim = Buffer.from(`--${boundary}`);
  const parts: string[] = [];
  let pos = raw.indexOf(delim);
  if (pos < 0) return null;
  while (pos >= 0) {
    const start = pos + delim.length;
    if (raw.subarray(start, start + 2).toString() === '--') break;
    const next = raw.indexOf(delim, start);
    if (next < 0) break;
    let part = raw.subarray(start, next);
    if (part.subarray(0, 2).toString() === '\r\n') part = part.subarray(2);
    if (part.subarray(-2).toString() === '\r\n') part = part.subarray(0, -2);
    const split = part.indexOf('\r\n\r\n');
    const head = split >= 0 ? part.subarray(0, split).toString('utf8') : '';
    const body = split >= 0 ? part.subarray(split + 4) : part;
    const headers = head
      .split('\r\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.indexOf(':');
        return `${l.slice(0, i).trim().toLowerCase()}:${l.slice(i + 1).trim()}`;
      })
      .sort()
      .join('\n');
    parts.push(`${headers}\n${createHash('sha256').update(body).digest('hex')}`);
    pos = next;
  }
  return parts.sort().join('\n--\n');
}

/**
 * Canonical body hash (H-1..H-5, H-7). JSON: sorted keys (raw bytes when a
 * number would lose precision). Form: sorted pairs. Multipart: per part.
 * Other / binary: raw bytes. `key` turns it into an HMAC (H-7 seam).
 */
export function hashBody(
  raw: Buffer | undefined,
  contentType: string | undefined,
  key?: string
): string {
  if (!raw || raw.length === 0) return EMPTY_BODY_HASH;
  const type = mediaType(contentType);
  if (type === 'application/json' || type.endsWith('+json')) {
    const text = raw.toString('utf8');
    if (!hasUnsafeNumber(text)) {
      try {
        return digest(`json:${canonicalJson(JSON.parse(text))}`, key);
      } catch {
        /* not JSON after all: hash bytes */
      }
    }
    return digest(Buffer.concat([Buffer.from('raw:'), raw]), key);
  }
  if (type === 'application/x-www-form-urlencoded') {
    const pairs = [...new URLSearchParams(raw.toString('utf8')).entries()]
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .sort();
    return digest(`form:${pairs.join('&')}`, key);
  }
  if (type.startsWith('multipart/')) {
    const canon = multipartCanonical(raw, boundaryOf(contentType));
    if (canon !== null) return digest(`multipart:${canon}`, key);
  }
  return digest(Buffer.concat([Buffer.from('raw:'), raw]), key);
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

export function getIdempotencyKey(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  return headerValue(headers, 'Idempotency-Key')?.trim() || undefined;
}

/** SEC-3: allow-listed request headers; sensitive ones kept as a placeholder. */
export function captureRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
  redaction: RedactionConfig = {}
): Record<string, string> {
  const sensitive = new Set([
    ...DEFAULT_REDACTED_REQUEST_HEADERS,
    ...(redaction.requestHeaders ?? []).map((h) => h.toLowerCase())
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (v == null) continue;
    if (sensitive.has(key)) out[key] = REDACTED;
    else if (CAPTURED_REQUEST_HEADERS.includes(key)) {
      out[key] = Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  return out;
}

/** SEC-3: Set-Cookie (each value) and configured response headers are redacted. */
export function redactResponseHeaders(
  headers: Record<string, string[]>,
  redaction: RedactionConfig = {}
): Record<string, string[]> {
  // F2: the same secret headers as on the request side, and the shared extras, in both directions
  const sensitive = new Set([
    'set-cookie',
    ...DEFAULT_REDACTED_REQUEST_HEADERS,
    ...(redaction.responseHeaders ?? []).map((h) => h.toLowerCase()),
    ...(redaction.requestHeaders ?? []).map((h) => h.toLowerCase())
  ]);
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = sensitive.has(k.toLowerCase()) ? v.map(() => REDACTED) : [...v];
  }
  return out;
}

/** RF-1 / P-3: utf8 only for valid UTF-8 text without NUL; base64 otherwise. */
export function encodeBody(body: Buffer, forceBase64 = false): Pick<CassetteResponseCapture, 'body' | 'bodyEncoding'> {
  if (!forceBase64 && !body.includes(0)) {
    const text = body.toString('utf8');
    if (Buffer.byteLength(text, 'utf8') === body.length && Buffer.from(text, 'utf8').equals(body)) {
      return { body: text, bodyEncoding: 'utf8' };
    }
  }
  return { body: body.toString('base64'), bodyEncoding: 'base64' };
}

export function decodeBody(resp: Pick<CassetteResponseCapture, 'body' | 'bodyEncoding'>): Buffer {
  return resp.bodyEncoding === 'base64'
    ? Buffer.from(resp.body, 'base64')
    : Buffer.from(resp.body, 'utf8');
}

export type IdempotencyCacheEntry = {
  bodyHash: string;
  interaction: CassetteInteraction;
};

/**
 * A2: replay session state, in memory on the owning instance. A new epoch is
 * minted on every reset (SS-2) and on every new owner; it scopes the
 * idempotency cache and is exposed as X-Mockora-Session.
 */
export class CassetteSession {
  epoch = randomUUID();
  currentState = 'INITIAL';
  used = new Set<number>();
  idempotency = new Map<string, IdempotencyCacheEntry>();

  reset() {
    this.epoch = randomUUID();
    this.currentState = 'INITIAL';
    this.used.clear();
    this.idempotency.clear();
  }

  /** ID-1: (environmentId implicit per session, epoch, method, path, key). */
  idempotencyScope(method: string, path: string, key: string) {
    return `${this.epoch}\n${method.toUpperCase()}\n${path}\n${key}`;
  }
}

export type ReplayRequest = { method: string; path: string; bodyHash: string };

export type FailedCheck =
  | 'method'
  | 'path'
  | 'body_hash'
  | 'state_required'
  | 'occurrences_exhausted';

export type MatchResult =
  | { ok: true; interaction: CassetteInteraction }
  | { ok: false; failedChecks: FailedCheck[] };

/**
 * A3 matching. `occurrence`: method + normalized path/query + body hash, then
 * the lowest unused occurrence. `strict`: additionally requires the state
 * chain. Exhausted occurrences are a miss, never a repeat.
 */
export function matchInteraction(
  doc: CassetteDocument,
  session: CassetteSession,
  req: ReplayRequest,
  mode: CassetteMatchMode = 'occurrence'
): MatchResult {
  const method = req.method.toUpperCase();
  const same = doc.interactions.filter(
    (i) =>
      i.request.method === method &&
      i.request.path === req.path &&
      i.request.body_hash === req.bodyHash
  );
  if (!same.length) {
    const byPath = doc.interactions.filter((i) => i.request.path === req.path);
    if (!byPath.length) return { ok: false, failedChecks: ['path'] };
    if (!byPath.some((i) => i.request.method === method)) {
      return { ok: false, failedChecks: ['method'] };
    }
    return { ok: false, failedChecks: ['body_hash'] };
  }
  const unused = same
    .filter((i) => !session.used.has(i.sequence))
    .sort((a, b) => a.sequence - b.sequence);
  if (!unused.length) return { ok: false, failedChecks: ['occurrences_exhausted'] };
  if (mode === 'strict') {
    const hit = unused.find((i) => i.state_required === session.currentState);
    return hit ? { ok: true, interaction: hit } : { ok: false, failedChecks: ['state_required'] };
  }
  return { ok: true, interaction: unused[0]! };
}

export function applyReplayMatch(session: CassetteSession, interaction: CassetteInteraction) {
  session.used.add(interaction.sequence);
  session.currentState = interaction.state_next;
}
