/**
 * RECORD/REPLAY cassette model (spec §3, decisions A1, A3, A8, SEC-3/4).
 * Pure data helpers only; hashing and matching live in @mockora/runtime.
 */
export type TrafficMode = 'mock' | 'record' | 'replay';

/** A3: `occurrence` (default) or the opt-in `strict` state chain. */
export type CassetteMatchMode = 'occurrence' | 'strict';

export const CASSETTE_LIMITS = {
  /** SEC-4 */
  maxEntries: 10_000,
  maxCassetteBytes: 50 * 1024 * 1024,
  maxBodyBytes: 5 * 1024 * 1024
} as const;

export type CassetteLimits = {
  maxEntries: number;
  maxCassetteBytes: number;
  maxBodyBytes: number;
};

export const REDACTED = '[REDACTED]';

/** SEC-3: request headers whose values are never stored. */
export const DEFAULT_REDACTED_REQUEST_HEADERS = [
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  'x-mockora-env-token'
];

/** SEC-3 (Josh): query params redacted before hashing and storage. */
export const DEFAULT_REDACTED_QUERY_PARAMS = ['token', 'api_key', 'access_token'];

/** Request headers kept (allow-listed subset) for diagnostics. */
export const CAPTURED_REQUEST_HEADERS = [
  'content-type',
  'accept',
  'idempotency-key',
  'user-agent',
  'x-request-id'
];

export interface CassetteRequestCapture {
  method: string;
  /** Path + normalized (sorted, redacted) query */
  path: string;
  /** Allow-listed subset, redacted */
  headers: Record<string, string>;
  /** Hash of the canonical body (H-1..H-5), computed after redaction */
  body_hash: string;
  /** ID-2: stored for diagnostics only, never used for matching */
  idempotencyKey?: string;
}

export interface CassetteResponseCapture {
  status: number;
  /** RF-3: multi-value (Set-Cookie). content-length / content-encoding dropped (A8). */
  headers: Record<string, string[]>;
  body: string;
  /** RF-1: binary safety */
  bodyEncoding: 'utf8' | 'base64';
  /** A8: decoding failed or the encoding is unknown; body is the raw bytes. */
  rawEncoded?: boolean;
}

export interface CassetteInteraction {
  id: string;
  /** Assigned when the request ARRIVES; unique and ordered, gaps allowed. */
  sequence: number;
  state_required: string;
  state_next: string;
  recordedAt: string;
  request: CassetteRequestCapture;
  response: CassetteResponseCapture;
}

export interface CassetteDocument {
  version: 1;
  interactions: CassetteInteraction[];
}

export function createEmptyCassette(): CassetteDocument {
  return { version: 1, interactions: [] };
}

export function normalizeTrafficMode(raw: unknown): TrafficMode {
  return raw === 'record' || raw === 'replay' ? raw : 'mock';
}

export function normalizeCassetteMatchMode(raw: unknown): CassetteMatchMode {
  return raw === 'strict' ? 'strict' : 'occurrence';
}

/** P-5: environment ids that are safe to use as file names (UUID or slug). */
export function isSafeEnvironmentId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
}

/**
 * Strict chain derived from sequence order: each entry requires the previous
 * entry's state (INITIAL for the first). Derived, so gaps are harmless.
 */
export function rechainStates(interactions: CassetteInteraction[]): CassetteInteraction[] {
  const sorted = [...interactions].sort((a, b) => a.sequence - b.sequence);
  let prev = 'INITIAL';
  return sorted.map((i) => {
    const next = `s${i.sequence}`;
    const out = { ...i, state_required: prev, state_next: next };
    prev = next;
    return out;
  });
}

function toHeaderList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x ?? ''));
  if (v == null) return [];
  return [String(v)];
}

/** Lenient read of stored / legacy data (never throws). */
export function normalizeCassette(raw: unknown): CassetteDocument {
  if (!raw || typeof raw !== 'object') return createEmptyCassette();
  const list = (raw as { interactions?: unknown }).interactions;
  const interactions = Array.isArray(list) ? list : [];
  const seen = new Set<number>();
  const out: CassetteInteraction[] = [];
  interactions.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const i = item as Record<string, any>;
    const sequence =
      typeof i.sequence === 'number' && Number.isInteger(i.sequence) && i.sequence > 0
        ? i.sequence
        : idx + 1;
    if (seen.has(sequence)) return;
    seen.add(sequence);
    const respHeaders: Record<string, string[]> = {};
    if (i.response?.headers && typeof i.response.headers === 'object') {
      for (const [k, v] of Object.entries(i.response.headers)) {
        respHeaders[k.toLowerCase()] = toHeaderList(v);
      }
    }
    const reqHeaders: Record<string, string> = {};
    if (i.request?.headers && typeof i.request.headers === 'object') {
      for (const [k, v] of Object.entries(i.request.headers)) {
        reqHeaders[k.toLowerCase()] = String(v ?? '');
      }
    }
    out.push({
      id: String(i.id ?? `txn_${sequence}`),
      sequence,
      state_required: String(i.state_required ?? ''),
      state_next: String(i.state_next ?? ''),
      recordedAt: typeof i.recordedAt === 'string' ? i.recordedAt : new Date(0).toISOString(),
      request: {
        method: String(i.request?.method ?? 'GET').toUpperCase(),
        path: String(i.request?.path ?? '/'),
        headers: reqHeaders,
        body_hash: String(i.request?.body_hash ?? ''),
        ...(typeof i.request?.idempotencyKey === 'string'
          ? { idempotencyKey: i.request.idempotencyKey }
          : {})
      },
      response: {
        status: Number(i.response?.status ?? 200),
        headers: respHeaders,
        body: String(i.response?.body ?? ''),
        bodyEncoding: i.response?.bodyEncoding === 'base64' ? 'base64' : 'utf8',
        ...(i.response?.rawEncoded === true ? { rawEncoded: true } : {})
      }
    });
  });
  return { version: 1, interactions: rechainStates(out) };
}

export function decodedBodyLength(resp: Pick<CassetteResponseCapture, 'body' | 'bodyEncoding'>) {
  if (resp.bodyEncoding === 'base64') {
    const s = resp.body.replace(/=+$/, '');
    return Math.floor((s.length * 3) / 4);
  }
  // utf8 byte length without Buffer (shared runs in the browser too)
  return new TextEncoder().encode(resp.body).length;
}

/** Approximate stored size of one entry (JSON bytes). */
export function interactionBytes(i: CassetteInteraction) {
  return new TextEncoder().encode(JSON.stringify(i)).length;
}

export type CassetteValidation =
  | { ok: true; document: CassetteDocument }
  | { ok: false; status: 400 | 413; error: string };

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * P-7: strict validation for PUT / import. 400 for malformed input, 413 when
 * a SEC-4 cap is exceeded. Never partially applies.
 */
export function validateCassetteDocument(
  raw: unknown,
  limits: CassetteLimits = CASSETTE_LIMITS
): CassetteValidation {
  const bad = (error: string): CassetteValidation => ({ ok: false, status: 400, error });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('Cassette must be an object');
  const doc = raw as { version?: unknown; interactions?: unknown };
  if (doc.version !== undefined && doc.version !== 1) return bad('Unsupported cassette version');
  if (!Array.isArray(doc.interactions)) return bad('interactions must be an array');
  if (doc.interactions.length > limits.maxEntries) {
    return { ok: false, status: 413, error: `Cassette exceeds ${limits.maxEntries} entries` };
  }
  const seqs = new Set<number>();
  let total = 0;
  for (let n = 0; n < doc.interactions.length; n++) {
    const i = doc.interactions[n] as Record<string, any>;
    const at = `interactions[${n}]`;
    if (!i || typeof i !== 'object') return bad(`${at} must be an object`);
    if (!Number.isInteger(i.sequence) || i.sequence < 1) return bad(`${at}.sequence must be a positive integer`);
    if (seqs.has(i.sequence)) return bad(`${at}.sequence ${i.sequence} is duplicated`);
    seqs.add(i.sequence);
    const req = i.request;
    if (!req || typeof req !== 'object') return bad(`${at}.request is required`);
    if (typeof req.method !== 'string' || !/^[A-Za-z]{1,16}$/.test(req.method)) return bad(`${at}.request.method is invalid`);
    if (typeof req.path !== 'string' || !req.path.startsWith('/')) return bad(`${at}.request.path must start with /`);
    if (typeof req.body_hash !== 'string') return bad(`${at}.request.body_hash must be a string`);
    if (req.headers !== undefined && (typeof req.headers !== 'object' || Array.isArray(req.headers))) {
      return bad(`${at}.request.headers must be an object`);
    }
    const res = i.response;
    if (!res || typeof res !== 'object') return bad(`${at}.response is required`);
    if (!Number.isInteger(res.status) || res.status < 100 || res.status > 599) return bad(`${at}.response.status is invalid`);
    if (res.headers !== undefined) {
      if (typeof res.headers !== 'object' || Array.isArray(res.headers)) return bad(`${at}.response.headers must be an object`);
      for (const v of Object.values(res.headers)) {
        const ok = typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
        if (!ok) return bad(`${at}.response.headers values must be strings or string arrays`);
      }
    }
    if (typeof res.body !== 'string') return bad(`${at}.response.body must be a string`);
    const enc = res.bodyEncoding ?? 'utf8';
    if (enc !== 'utf8' && enc !== 'base64') return bad(`${at}.response.bodyEncoding is invalid`);
    if (enc === 'base64' && !BASE64_RE.test(res.body)) return bad(`${at}.response.body is not valid base64`);
    if (decodedBodyLength({ body: res.body, bodyEncoding: enc }) > limits.maxBodyBytes) {
      return { ok: false, status: 413, error: `${at} body exceeds ${limits.maxBodyBytes} bytes` };
    }
    total += new TextEncoder().encode(JSON.stringify(i)).length;
    if (total > limits.maxCassetteBytes) {
      return { ok: false, status: 413, error: `Cassette exceeds ${limits.maxCassetteBytes} bytes` };
    }
  }
  return { ok: true, document: normalizeCassette(doc) };
}

/**
 * H-4 / H-6: stable path key: pathname + query sorted by key (stable for
 * repeated keys), with sensitive params redacted BEFORE hashing/storage.
 */
export function normalizeRequestPath(
  urlOrPath: string,
  redactParams: readonly string[] = DEFAULT_REDACTED_QUERY_PARAMS
): string {
  const redact = new Set(redactParams.map((p) => p.toLowerCase()));
  try {
    const u = /^https?:\/\//i.test(urlOrPath)
      ? new URL(urlOrPath)
      : new URL(urlOrPath, 'http://cassette.local');
    const path = u.pathname || '/';
    const params = [...u.searchParams.entries()]
      .map(([k, v], idx) => ({ k, v: redact.has(k.toLowerCase()) ? REDACTED : v, idx }))
      .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.idx - b.idx));
    if (!params.length) return path;
    return `${path}?${params
      .map(({ k, v }) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&')}`;
  } catch {
    return urlOrPath.split('#')[0] || '/';
  }
}
