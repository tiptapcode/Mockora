import { createHash, createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { JSONPath } from 'jsonpath-plus';
import { RE2JS } from 're2js';
import {
  DEFAULT_REDACTED_QUERY_PARAMS,
  DEFAULT_REDACTED_REQUEST_HEADERS,
  JOURNAL_LIMITS,
  JOURNAL_MATCHED_BY,
  REDACTED,
  normalizeRequestPath,
  type JournalEntry,
  type JournalLimits,
  type JournalMatchedBy,
  type VerifyCount,
  type VerifyNearMiss,
  type VerifyRequest,
  type VerifyResult
} from '@mockora/shared';

/** CV-10 caps on what a verify call may ask for. */
export const VERIFY_LIMITS = {
  maxPatternLength: 512,
  maxJsonPathLength: 512,
  maxResults: 100,
  maxNearMisses: 5
} as const;

export class VerifyInputError extends Error {
  readonly status = 400;
  constructor(
    message: string,
    readonly reason: 'invalid_verify_request' | 'redacted_literal_not_allowed' = 'invalid_verify_request'
  ) {
    super(message);
  }
}

/** R3-2: the redaction marker as a matcher value would match any secret. */
function rejectRedactedLiteral(field: string, v: unknown) {
  if (typeof v === 'string' && v.trim().toLowerCase() === REDACTED.toLowerCase()) {
    throw new VerifyInputError(`${field} cannot be the literal ${REDACTED}`, 'redacted_literal_not_allowed');
  }
}

/** RB-7 / CV-8: the verify window crossed an owner-epoch change. */
export class JournalEpochChangedError extends Error {
  readonly status = 409;
  readonly code = 'journal_epoch_changed';
  constructor(
    readonly currentEpoch: string,
    readonly requestedEpoch: string | undefined,
    message: string
  ) {
    super(message);
  }
}

export type JournalCapture = {
  method: string;
  originalUrl: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer | undefined;
  matchedBy: JournalMatchedBy;
  matchedRouteId?: string;
  idempotentReplay: boolean;
  status: number;
  stream?: JournalEntry['stream'];
};

export type JournalRedaction = { headers?: readonly string[]; queryParams?: readonly string[] };

function isUtf8(buf: Buffer) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

export function entryBytes(e: JournalEntry) {
  // Body dominates; headers/query/url are small and bounded by Node's header cap.
  return e.body.length + e.url.length + JSON.stringify(e.headers).length + 256;
}

/**
 * CV-1 / CV-7 / CV-8: the per-environment request journal. An in-memory ring
 * on the A2 owner, appended synchronously before the response is written,
 * tagged with the owner epoch. Oldest entries go first at 10,000 entries,
 * 24 h or 64 MB (configurable), whichever comes first.
 */
export class RequestJournal {
  private entries: JournalEntry[] = [];
  private bytes = 0;
  private seq = 0;
  /** Owner epoch; a new owner (restart, failover, restore) is a new epoch. */
  readonly epoch: string;
  readonly epochStartedAt: number;
  /**
   * RB-7: an earlier epoch is known to have served this environment (from the
   * backup, or a restart in this process), so unscoped verifies are unsafe.
   */
  private priorEpoch = false;
  /** RB-3: entries appended or updated since the last flush. */
  private dirty = new Map<string, JournalEntry>();
  private droppedSinceFlush = false;
  readonly limits: JournalLimits;
  private redactHeaders: Set<string>;
  private redactParams: string[];
  /** Q7: per-org H-7 key; when set, redacted header values keep an HMAC. */
  private secretKey: string | undefined;

  constructor(opts: { limits?: Partial<JournalLimits>; redaction?: JournalRedaction; epoch?: string; now?: number; secretKey?: string } = {}) {
    this.secretKey = opts.secretKey || undefined;
    this.limits = { ...JOURNAL_LIMITS, ...(opts.limits ?? {}) };
    this.epoch = opts.epoch ?? randomUUID();
    this.epochStartedAt = opts.now ?? Date.now();
    this.redactHeaders = new Set(
      [...DEFAULT_REDACTED_REQUEST_HEADERS, ...(opts.redaction?.headers ?? [])].map((h) => h.toLowerCase())
    );
    this.redactParams = [...DEFAULT_REDACTED_QUERY_PARAMS, ...(opts.redaction?.queryParams ?? [])];
  }

  get size() {
    return this.entries.length;
  }

  get byteSize() {
    return this.bytes;
  }

  get hasPriorEpoch() {
    return this.priorEpoch;
  }

  markPriorEpoch() {
    this.priorEpoch = true;
  }

  /** SEC-3 redaction, body cap and full-body hash; then the ring append. */
  append(capture: JournalCapture, now = Date.now()): JournalEntry {
    const raw = capture.body ?? Buffer.alloc(0);
    const cap = this.limits.maxBodyBytes;
    const truncated = raw.length > cap;
    const kept = truncated ? raw.subarray(0, cap) : raw;
    const utf8 = isUtf8(kept) || (truncated && isUtf8(raw.subarray(0, Math.max(0, cap - 3))));
    const url = normalizeRequestPath(capture.originalUrl, this.redactParams);
    const parsed = new URL(url, 'http://journal.local');
    const query: Record<string, string | string[]> = {};
    for (const [k, v] of parsed.searchParams) {
      const prev = query[k];
      query[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
    }
    const headers: Record<string, string> = {};
    const secretHeaderHmacs: Record<string, string> = {};
    for (const [k, v] of Object.entries(capture.headers)) {
      if (v === undefined) continue;
      const key = k.toLowerCase();
      const value = Array.isArray(v) ? v.join(', ') : String(v);
      if (this.redactHeaders.has(key)) {
        // Q7: the secret never sits at rest; only its keyed hash does
        headers[key] = REDACTED;
        const h = this.secretHeaderHmac(key, value);
        if (h) secretHeaderHmacs[key] = h;
      } else {
        headers[key] = value;
      }
    }
    this.seq += 1;
    const entry: JournalEntry = {
      id: randomUUID(),
      seq: this.seq,
      epoch: this.epoch,
      timestamp: new Date(now).toISOString(),
      ts: now,
      method: capture.method.toUpperCase(),
      path: parsed.pathname,
      url,
      query,
      headers,
      ...(Object.keys(secretHeaderHmacs).length ? { secretHeaderHmacs } : {}),
      body: utf8 ? new TextDecoder('utf-8').decode(kept) : kept.toString('base64'),
      bodyEncoding: utf8 ? 'utf8' : 'base64',
      bodyBytes: raw.length,
      bodySha256: createHash('sha256').update(raw).digest('hex'),
      bodyTruncated: truncated,
      matchedBy: capture.matchedBy,
      ...(capture.matchedRouteId ? { matchedRouteId: capture.matchedRouteId } : {}),
      idempotentReplay: capture.idempotentReplay,
      status: capture.status,
      ...(capture.stream ? { stream: { ...capture.stream } } : {})
    };
    this.push(entry, now);
    return entry;
  }

  /**
   * Q7: HMAC-SHA256 with the per-org H-7 key over a domain-separated
   * (name, value) pair; null without a key (standalone runtime).
   */
  secretHeaderHmac(name: string, value: string): string | null {
    if (!this.secretKey) return null;
    return createHmac('sha256', this.secretKey)
      .update(`mockora/journal-secret-header/v1\0${name.toLowerCase()}\0${value}`)
      .digest('hex');
  }

  /** SE-10: a stream's entry is updated when it closes. */
  update(entry: JournalEntry, patch: Partial<Pick<JournalEntry, 'status' | 'stream'>>) {
    Object.assign(entry, patch);
    if (this.entries.includes(entry)) this.dirty.set(entry.id, entry);
  }

  private push(entry: JournalEntry, now: number) {
    this.entries.push(entry);
    this.bytes += entryBytes(entry);
    this.dirty.set(entry.id, entry);
    this.enforce(now);
  }

  /** CV-7 caps, oldest first (V8, V8b). */
  enforce(now = Date.now()) {
    const minTs = now - this.limits.maxAgeMs;
    let drop = 0;
    let bytes = this.bytes;
    while (
      drop < this.entries.length &&
      (this.entries.length - drop > this.limits.maxEntries ||
        bytes > this.limits.maxBytes ||
        this.entries[drop]!.ts < minTs)
    ) {
      bytes -= entryBytes(this.entries[drop]!);
      this.dirty.delete(this.entries[drop]!.id);
      drop += 1;
    }
    if (drop) {
      this.entries.splice(0, drop);
      this.bytes = bytes;
      this.droppedSinceFlush = true;
    }
  }

  /** RB-6 / RB-8: entries loaded from the backup keep their epoch. */
  restore(entries: JournalEntry[], now = Date.now()) {
    const sorted = [...entries].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    for (const e of sorted) {
      const entry = { ...e, restored: true };
      if (entry.stream?.open) entry.stream = { ...entry.stream, open: false, endReason: entry.stream.endReason ?? 'owner_restarted' };
      this.entries.push(entry);
      this.bytes += entryBytes(entry);
      if (entry.epoch !== this.epoch) this.priorEpoch = true;
    }
    this.seq = Math.max(this.seq, ...sorted.map((e) => (e.epoch === this.epoch ? e.seq : 0)), 0);
    this.enforce(now);
    // what was just loaded is already in the backup
    this.dirty.clear();
    this.droppedSinceFlush = false;
  }

  /** CV-4 / RB-9: empty, and forget earlier epochs (a suite starts from zero). */
  reset() {
    this.entries = [];
    this.bytes = 0;
    this.dirty.clear();
    this.droppedSinceFlush = false;
    this.priorEpoch = false;
  }

  list(filter: { unmatched?: boolean; matchedBy?: JournalMatchedBy; limit?: number; since?: number; beforeSeq?: number } = {}) {
    return this.page(filter).entries;
  }

  /**
   * D7: the newest `limit` matching entries (oldest first, as before) with
   * seq < beforeSeq, and whether older matching entries remain.
   */
  page(filter: { unmatched?: boolean; matchedBy?: JournalMatchedBy; limit?: number; since?: number; beforeSeq?: number } = {}) {
    let out = this.entries;
    if (filter.unmatched) out = out.filter((e) => e.matchedBy === 'miss');
    if (filter.matchedBy) out = out.filter((e) => e.matchedBy === filter.matchedBy);
    if (filter.since !== undefined) out = out.filter((e) => e.ts >= filter.since!);
    if (filter.beforeSeq !== undefined) out = out.filter((e) => e.seq < filter.beforeSeq!);
    const limit = Math.min(Math.max(1, filter.limit ?? 1000), this.limits.maxEntries);
    return { entries: out.slice(-limit), more: out.length > limit };
  }

  all() {
    return this.entries;
  }

  /** RB-3: what changed since the last flush (new or updated entries). */
  takeDirty(): { entries: JournalEntry[]; dropped: boolean } {
    const entries = [...this.dirty.values()];
    const dropped = this.droppedSinceFlush;
    this.dirty.clear();
    this.droppedSinceFlush = false;
    return { entries, dropped };
  }

  get isDirty() {
    return this.dirty.size > 0 || this.droppedSinceFlush;
  }

  verify(req: VerifyRequest, now = Date.now()): VerifyResult {
    return verifyJournal(this, req, now);
  }
}

// ---------------------------------------------------------------------------
// Verify (CV-2, CV-7, CV-10, RB-7)

type Compiled = {
  method?: string;
  path?: string;
  pathRegex?: RE2JS;
  query?: [string, string][];
  /** `true` / `false`: the header was / was not sent (presence only). */
  headers?: [string, string | boolean][];
  body?: CompiledBody;
  since?: number;
  until?: number;
  matchedBy?: JournalMatchedBy;
  idempotentReplay?: boolean;
};

type CompiledBody =
  | { kind: 'equals'; value: unknown; sha: string }
  | { kind: 'contains'; text: string }
  | { kind: 'jsonPath'; path: string; equals?: { value: unknown } };

function toMs(v: string | number | undefined, field: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) throw new VerifyInputError(`${field} must be an ISO time or epoch ms`);
  return n;
}

function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

/** `$.amount == 50000` shorthand → path + expected value. */
function splitJsonPath(expr: string, explicit: unknown): { path: string; equals?: { value: unknown } } {
  const m = /^(.*?)\s*==\s*(.+)$/.exec(expr);
  if (m && explicit === undefined) {
    let value: unknown = m[2]!.trim();
    try {
      value = JSON.parse(String(value));
    } catch {
      /* bare string */
    }
    return { path: m[1]!.trim(), equals: { value } };
  }
  return { path: expr.trim(), ...(explicit !== undefined ? { equals: { value: explicit } } : {}) };
}

export function normalizeCount(count: VerifyRequest['count']): VerifyCount {
  if (count === undefined || count === null) return { atLeast: 1 };
  if (typeof count === 'number') return { exactly: count };
  const out: VerifyCount = {};
  for (const k of ['exactly', 'atLeast', 'atMost'] as const) {
    const v = count[k];
    if (v === undefined) continue;
    if (!Number.isInteger(v) || v < 0) throw new VerifyInputError(`count.${k} must be a non-negative integer`);
    out[k] = v;
  }
  if (out.exactly !== undefined && (out.atLeast !== undefined || out.atMost !== undefined)) {
    throw new VerifyInputError('count.exactly cannot be combined with atLeast/atMost');
  }
  if (!Object.keys(out).length) return { atLeast: 1 };
  return out;
}

function compile(req: VerifyRequest, maxAgeMs: number, now: number): Compiled {
  const c: Compiled = {};
  if (req.method) c.method = String(req.method).toUpperCase();
  if (req.path) c.path = String(req.path);
  if (req.pathRegex !== undefined && req.pathRegex !== '') {
    const pattern = String(req.pathRegex);
    if (pattern.length > VERIFY_LIMITS.maxPatternLength) {
      throw new VerifyInputError(`pathRegex is longer than ${VERIFY_LIMITS.maxPatternLength} characters`);
    }
    try {
      // CV-10: RE2 semantics, linear time; no backreferences or lookaround.
      c.pathRegex = RE2JS.compile(pattern);
    } catch (err) {
      throw new VerifyInputError(`pathRegex is not a valid RE2 pattern: ${(err as Error).message}`);
    }
  }
  if (req.query && typeof req.query === 'object') {
    c.query = Object.entries(req.query).map(([k, v]) => {
      rejectRedactedLiteral(`query.${k}`, v);
      return [k, String(v)];
    });
  }
  if (req.headers && typeof req.headers === 'object') {
    c.headers = Object.entries(req.headers).map(([k, v]) => {
      rejectRedactedLiteral(`headers.${k}`, v);
      return [k.toLowerCase(), typeof v === 'boolean' ? v : String(v)];
    });
  }
  if (req.body && typeof req.body === 'object') {
    const b = req.body;
    const set = ['equals', 'contains', 'jsonPath'].filter((k) => (b as Record<string, unknown>)[k] !== undefined);
    if (set.length > 1) throw new VerifyInputError('body takes one of equals, contains or jsonPath');
    if (b.equals !== undefined) {
      const text = typeof b.equals === 'string' ? b.equals : JSON.stringify(b.equals);
      c.body = { kind: 'equals', value: b.equals, sha: sha256(text) };
    } else if (b.contains !== undefined) {
      c.body = { kind: 'contains', text: String(b.contains) };
    } else if (b.jsonPath !== undefined) {
      const expr = String(b.jsonPath);
      if (expr.length > VERIFY_LIMITS.maxJsonPathLength) {
        throw new VerifyInputError(`jsonPath is longer than ${VERIFY_LIMITS.maxJsonPathLength} characters`);
      }
      const split = splitJsonPath(expr, b.jsonPathEquals);
      if (!split.path.startsWith('$')) throw new VerifyInputError('jsonPath must start with $');
      // CV-10 / V14: filter and script expressions never run (eval: false).
      if (/\?\s*\(|\(\s*@|\(\s*\)/.test(split.path)) {
        throw new VerifyInputError('jsonPath filter and script expressions are not supported');
      }
      c.body = { kind: 'jsonPath', path: split.path, ...(split.equals ? { equals: split.equals } : {}) };
    }
  }
  // CV-10: the time window is capped at the journal's age cap.
  c.since = toMs(req.since, 'since');
  c.until = toMs(req.until, 'until');
  if (c.since !== undefined && c.since < now - maxAgeMs) c.since = now - maxAgeMs;
  if (c.since !== undefined && c.until !== undefined && c.until < c.since) {
    throw new VerifyInputError('until is before since');
  }
  if (req.matchedBy) {
    if (!JOURNAL_MATCHED_BY.includes(req.matchedBy)) {
      throw new VerifyInputError('matchedBy must be route, cassette, miss or proxy');
    }
    c.matchedBy = req.matchedBy;
  }
  if (typeof req.idempotentReplay === 'boolean') c.idempotentReplay = req.idempotentReplay;
  return c;
}

type Outcome = 'match' | 'miss' | 'indeterminate';

function bodyOutcome(entry: JournalEntry, m: CompiledBody): Outcome {
  if (m.kind === 'equals') {
    // CV-7 / V9: equals compares the full-body hash, so truncation is moot.
    if (entry.bodySha256 === m.sha) return 'match';
    if (!entry.bodyTruncated && typeof m.value !== 'string' && entry.bodyEncoding === 'utf8') {
      try {
        return isDeepStrictEqual(JSON.parse(entry.body), m.value) ? 'match' : 'miss';
      } catch {
        return 'miss';
      }
    }
    return 'miss';
  }
  const text = entry.bodyEncoding === 'utf8' ? entry.body : Buffer.from(entry.body, 'base64').toString('latin1');
  if (m.kind === 'contains') {
    if (text.includes(m.text)) return 'match';
    // V10: the bytes past the cut were never stored
    return entry.bodyTruncated ? 'indeterminate' : 'miss';
  }
  if (entry.bodyTruncated) return 'indeterminate';
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return 'miss';
  }
  let values: unknown[];
  try {
    values = JSONPath({ path: m.path, json: json as object, eval: false, wrap: true }) as unknown[];
  } catch {
    return 'miss';
  }
  if (!Array.isArray(values) || !values.length) return 'miss';
  if (!m.equals) return 'match';
  return values.some((v) => isDeepStrictEqual(v, m.equals!.value)) ? 'match' : 'miss';
}

function evaluate(
  entry: JournalEntry,
  c: Compiled,
  secretHmacs: Map<string, string | null> = new Map()
): { outcome: Outcome; matched: number; failed: string[] } {
  const failed: string[] = [];
  let matched = 0;
  let indeterminate = false;
  const check = (field: string, ok: boolean) => {
    if (ok) matched += 1;
    else failed.push(field);
  };
  if (c.method !== undefined) check('method', entry.method === c.method);
  if (c.path !== undefined) check('path', entry.path === c.path);
  if (c.pathRegex) check('pathRegex', c.pathRegex.matcher(entry.path).find());
  if (c.query) {
    for (const [k, v] of c.query) {
      const actual = entry.query[k];
      check(`query.${k}`, Array.isArray(actual) ? actual.includes(v) : actual === v);
    }
  }
  if (c.headers) {
    for (const [k, v] of c.headers) {
      if (typeof v === 'boolean') {
        check(`headers.${k}`, (entry.headers[k] !== undefined) === v);
        continue;
      }
      // Q7: a redacted header matches by HMAC equality, never by its text
      const hmac = secretHmacs.get(k);
      const secretMatch =
        entry.headers[k] === REDACTED && Boolean(hmac) && entry.secretHeaderHmacs?.[k] === hmac;
      check(`headers.${k}`, entry.headers[k] === v || secretMatch);
    }
  }
  if (c.body) {
    const o = bodyOutcome(entry, c.body);
    if (o === 'indeterminate') indeterminate = true;
    else check('body', o === 'match');
  }
  if (c.matchedBy !== undefined) check('matchedBy', entry.matchedBy === c.matchedBy);
  if (c.idempotentReplay !== undefined) check('idempotentReplay', entry.idempotentReplay === c.idempotentReplay);
  const outcome: Outcome = failed.length ? 'miss' : indeterminate ? 'indeterminate' : 'match';
  return { outcome, matched, failed };
}

function satisfies(count: VerifyCount, n: number) {
  if (count.exactly !== undefined) return n === count.exactly;
  if (count.atLeast !== undefined && n < count.atLeast) return false;
  if (count.atMost !== undefined && n > count.atMost) return false;
  return true;
}

/** Minimal surface verify needs — memory journal or a Redis-loaded view. */
export type JournalVerifyView = {
  epoch: string;
  epochStartedAt: number;
  hasPriorEpoch: boolean;
  limits: JournalLimits;
  all(): JournalEntry[];
  secretHeaderHmac(name: string, value: string): string | null;
};

export function verifyJournal(journal: JournalVerifyView, req: VerifyRequest, now = Date.now()): VerifyResult {
  const count = normalizeCount(req.count);
  const atLeastOnly = count.atLeast !== undefined && count.exactly === undefined && count.atMost === undefined;
  const c = compile(req, journal.limits.maxAgeMs, now);
  const inWindow = journal
    .all()
    .filter((e) => (c.since === undefined || e.ts >= c.since) && (c.until === undefined || e.ts <= c.until));
  const epoch = journal.epoch;
  const windowInsideEpoch = c.since !== undefined && c.since >= journal.epochStartedAt;
  const crosses =
    (req.epoch !== undefined && req.epoch !== '' && req.epoch !== epoch) ||
    (!windowInsideEpoch && (journal.hasPriorEpoch || inWindow.some((e) => e.epoch !== epoch)));
  let candidates = inWindow.filter((e) => e.epoch === epoch);
  let source: VerifyResult['source'] = 'live';
  if (crosses) {
    // RB-7 / B3: exactly and atMost across a restart are always 409, even
    // with allowRestored; only atLeast + allowRestored may count restored entries.
    if (!req.allowRestored || !atLeastOnly) {
      throw new JournalEpochChangedError(
        epoch,
        req.epoch,
        req.epoch && req.epoch !== epoch
          ? 'The environment changed owner since this epoch; journal counts are not comparable'
          : 'The verify window crosses an owner change; pass a window inside the current epoch, or reset the journal'
      );
    }
    // RB-7: restored entries are a subset of what happened, so atLeast holds.
    candidates = inWindow;
    source = 'restored';
  } else if (req.allowRestored && !atLeastOnly) {
    throw new VerifyInputError('allowRestored is only valid with atLeast (RB-7)');
  }
  // Q7: expected values of headers the journal redacts, hashed once
  const secretHmacs = new Map<string, string | null>();
  for (const [k, v] of c.headers ?? []) if (typeof v === 'string') secretHmacs.set(k, journal.secretHeaderHmac(k, v));
  const matches: JournalEntry[] = [];
  const near: VerifyNearMiss[] = [];
  let indeterminateCount = 0;
  for (const entry of candidates) {
    const r = evaluate(entry, c, secretHmacs);
    if (r.outcome === 'match') matches.push(entry);
    else if (r.outcome === 'indeterminate') indeterminateCount += 1;
    else near.push({ entry, matchedFields: r.matched, failedFields: r.failed });
  }
  // With indeterminate entries the true count is in [n, n + k]; ok only if every value passes.
  let ok = true;
  for (let n = matches.length; n <= matches.length + indeterminateCount; n += 1) {
    if (!satisfies(count, n)) {
      ok = false;
      break;
    }
  }
  const limit = Math.min(Math.max(1, req.limit ?? VERIFY_LIMITS.maxResults), VERIFY_LIMITS.maxResults);
  const nearMisses = ok
    ? []
    : near
        .filter((n) => n.matchedFields > 0)
        .sort((a, b) => b.matchedFields - a.matchedFields || b.entry.ts - a.entry.ts)
        .slice(0, VERIFY_LIMITS.maxNearMisses);
  return {
    ok,
    actualCount: matches.length,
    indeterminateCount,
    matches: matches.slice(-limit),
    nearMisses,
    epoch,
    source,
    expected: count
  };
}
