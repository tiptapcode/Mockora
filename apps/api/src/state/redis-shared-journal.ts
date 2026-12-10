import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import {
  AuthorityUnavailableError,
  entryBytes,
  verifyJournal,
  type JournalCapture,
  type JournalPageFilter,
  type JournalRedaction,
  type JournalVerifyView,
  type SharedJournal
} from '@mockora/runtime';
import {
  DEFAULT_REDACTED_QUERY_PARAMS,
  DEFAULT_REDACTED_REQUEST_HEADERS,
  JOURNAL_LIMITS,
  REDACTED,
  normalizeRequestPath,
  type JournalEntry,
  type JournalLimits,
  type VerifyRequest,
  type VerifyResult
} from '@mockora/shared';
import { log } from '../ops/logger.js';

const APPEND_LUA = `
local meta = KEYS[1]
local entries = KEYS[2]
local order = KEYS[3]
local id = ARGV[1]
local raw = ARGV[2]
local seq = tonumber(ARGV[3])
local entryBytes = tonumber(ARGV[4])
local maxEntries = tonumber(ARGV[5])
local maxBytes = tonumber(ARGV[6])
local maxAgeMs = tonumber(ARGV[7])
local now = tonumber(ARGV[8])

redis.call('HSET', entries, id, raw)
redis.call('ZADD', order, seq, id)
local bytes = tonumber(redis.call('HINCRBY', meta, 'bytes', entryBytes))

local minTs = now - maxAgeMs
while true do
  local n = redis.call('ZCARD', order)
  if n == 0 then break end
  if n <= maxEntries and bytes <= maxBytes then
    local oldest = redis.call('ZRANGE', order, 0, 0)
    if not oldest[1] then break end
    local oraw = redis.call('HGET', entries, oldest[1])
    local ots = now
    if oraw then
      local ok, parsed = pcall(cjson.decode, oraw)
      if ok and parsed then ots = tonumber(parsed.ts) or now end
    end
    if ots >= minTs then break end
  end
  local oldest = redis.call('ZRANGE', order, 0, 0)
  if not oldest[1] then break end
  local oid = oldest[1]
  local oraw = redis.call('HGET', entries, oid)
  local obytes = 0
  if oraw then
    local ok, parsed = pcall(cjson.decode, oraw)
    if ok and parsed then obytes = tonumber(parsed._bytes) or 0 end
  end
  redis.call('ZREM', order, oid)
  redis.call('HDEL', entries, oid)
  bytes = tonumber(redis.call('HINCRBY', meta, 'bytes', -obytes))
  if bytes < 0 then
    redis.call('HSET', meta, 'bytes', '0')
    bytes = 0
  end
end

return {'ok', tostring(bytes)}
`;

const NEXT_SEQ_LUA = `
local meta = KEYS[1]
local seq = redis.call('HINCRBY', meta, 'seq', 1)
local epoch = redis.call('HGET', meta, 'epoch') or ''
return {tostring(seq), tostring(epoch)}
`;

type RedisJournalOptions = {
  url: string;
  environmentId: string;
  prefix?: string;
  limits?: Partial<JournalLimits>;
  redaction?: JournalRedaction;
  secretKey?: string;
  commandTimeoutMs?: number;
};

/** One buffer, so a request body is never used as both a string and an array. */
function captureBody(body: unknown): Buffer {
  if (typeof body === 'string') return Buffer.from(body);
  if (Array.isArray(body)) {
    const first = body.find((part) => typeof part === 'string');
    return Buffer.from(typeof first === 'string' ? first : '');
  }
  if (body instanceof Uint8Array) return Buffer.from(body);
  return Buffer.alloc(0);
}

function isUtf8(buf: Buffer) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Redis-backed request journal: append/page/verify are globally correct across
 * pods. Fail-closed on Redis errors (AuthorityUnavailableError).
 */
export class RedisSharedJournal implements SharedJournal {
  readonly kind = 'redis' as const;
  readonly limits: JournalLimits;
  private redis: Redis;
  private metaKey: string;
  private entriesKey: string;
  private orderKey: string;
  private _epoch: string;
  private _epochStartedAt: number;
  private _size = 0;
  private _bytes = 0;
  private priorEpoch = false;
  private redactHeaders: Set<string>;
  private redactParams: string[];
  private secretKey: string | undefined;
  private readyPromise: Promise<void>;
  private connectTimeoutMs: number;

  constructor(opts: RedisJournalOptions) {
    const prefix = opts.prefix ?? 'mockora:auth';
    const base = `${prefix}:{${opts.environmentId}}:j`;
    this.metaKey = `${base}:meta`;
    this.entriesKey = `${base}:entries`;
    this.orderKey = `${base}:order`;
    this.limits = { ...JOURNAL_LIMITS, ...(opts.limits ?? {}) };
    this.secretKey = opts.secretKey;
    this.redactHeaders = new Set(
      [...DEFAULT_REDACTED_REQUEST_HEADERS, ...(opts.redaction?.headers ?? [])].map((h) => h.toLowerCase())
    );
    this.redactParams = [...DEFAULT_REDACTED_QUERY_PARAMS, ...(opts.redaction?.queryParams ?? [])];
    this._epoch = randomUUID();
    this._epochStartedAt = Date.now();
    this.connectTimeoutMs = Math.max(opts.commandTimeoutMs ?? 1_000, 200);
    this.redis = new Redis(opts.url, {
      enableOfflineQueue: false,
      commandTimeout: opts.commandTimeoutMs ?? 1_000,
      maxRetriesPerRequest: 1,
      lazyConnect: false,
      connectTimeout: this.connectTimeoutMs
    });
    this.redis.on('error', (err) =>
      log.warn('redis_journal.error', { environmentId: opts.environmentId, error: err.message })
    );
    this.readyPromise = this.init().catch((err) => {
      log.warn('redis_journal.init_failed', {
        environmentId: opts.environmentId,
        error: err instanceof Error ? err.message : String(err)
      });
    });
  }

  get epoch() {
    return this._epoch;
  }
  get epochStartedAt() {
    return this._epochStartedAt;
  }
  get size() {
    return this._size;
  }
  get byteSize() {
    return this._bytes;
  }

  private async waitConnected() {
    if (this.redis.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Redis journal connect timeout')), this.connectTimeoutMs);
      const done = () => {
        clearTimeout(t);
        this.redis.off('ready', onReady);
        this.redis.off('error', onError);
        resolve();
      };
      const onReady = () => done();
      const onError = (e: Error) => {
        clearTimeout(t);
        this.redis.off('ready', onReady);
        this.redis.off('error', onError);
        reject(e);
      };
      this.redis.once('ready', onReady);
      this.redis.once('error', onError);
    });
  }

  private async init() {
    await this.waitConnected();
    const existing = await this.redis.hgetall(this.metaKey);
    if (existing.epoch) {
      this._epoch = existing.epoch;
      this._epochStartedAt = Number(existing.startedAt) || Date.now();
      this._size = Number(await this.redis.zcard(this.orderKey)) || 0;
      this._bytes = Number(existing.bytes) || 0;
      this.priorEpoch = existing.priorEpoch === '1';
      return;
    }
    await this.redis.hset(this.metaKey, {
      epoch: this._epoch,
      startedAt: String(this._epochStartedAt),
      seq: '0',
      bytes: '0',
      priorEpoch: '0'
    });
  }

  async ready() {
    try {
      await this.readyPromise;
      if (this.redis.status !== 'ready') await this.waitConnected();
      return String(await this.redis.ping()).toUpperCase() === 'PONG';
    } catch {
      return false;
    }
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      await this.readyPromise;
      if (this.redis.status !== 'ready') await this.waitConnected();
      return await fn();
    } catch (err) {
      if (err instanceof AuthorityUnavailableError) throw err;
      throw new AuthorityUnavailableError(
        err instanceof Error ? err.message : 'Redis journal unavailable',
        2
      );
    }
  }

  secretHeaderHmac(name: string, value: string): string | null {
    if (!this.secretKey) return null;
    return createHmac('sha256', this.secretKey)
      .update(`mockora/journal-secret-header/v1\0${name.toLowerCase()}\0${value}`)
      .digest('hex');
  }

  private buildEntry(capture: JournalCapture, seq: number, epoch: string, now: number): JournalEntry {
    const raw = captureBody(capture.body);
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
        headers[key] = REDACTED;
        const h = this.secretHeaderHmac(key, value);
        if (h) secretHeaderHmacs[key] = h;
      } else {
        headers[key] = value;
      }
    }
    return {
      id: randomUUID(),
      seq,
      epoch,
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
  }

  async append(capture: JournalCapture, now = Date.now()): Promise<JournalEntry> {
    return this.run(async () => {
      const seqRaw = (await this.redis.eval(NEXT_SEQ_LUA, 1, this.metaKey)) as string[];
      const seq = Number(seqRaw[0]);
      const epoch = seqRaw[1] || this._epoch;
      if (epoch) this._epoch = epoch;
      const entry = this.buildEntry(capture, seq, epoch, now);
      const bytes = entryBytes(entry);
      const stored = { ...entry, _bytes: bytes };
      const result = (await this.redis.eval(
        APPEND_LUA,
        3,
        this.metaKey,
        this.entriesKey,
        this.orderKey,
        entry.id,
        JSON.stringify(stored),
        String(seq),
        String(bytes),
        String(this.limits.maxEntries),
        String(this.limits.maxBytes),
        String(this.limits.maxAgeMs),
        String(now)
      )) as string[];
      this._bytes = Number(result[1]) || this._bytes + bytes;
      this._size = Number(await this.redis.zcard(this.orderKey)) || this._size + 1;
      return entry;
    });
  }

  async update(entry: JournalEntry, patch: Partial<Pick<JournalEntry, 'status' | 'stream'>>) {
    return this.run(async () => {
      Object.assign(entry, patch);
      const raw = await this.redis.hget(this.entriesKey, entry.id);
      let prev: JournalEntry & { _bytes?: number } = entry;
      if (raw) {
        try {
          prev = JSON.parse(raw) as JournalEntry & { _bytes?: number };
        } catch {
          /* use entry */
        }
      }
      const next = { ...prev, ...patch, _bytes: prev._bytes ?? entryBytes(entry) };
      await this.redis.hset(this.entriesKey, entry.id, JSON.stringify(next));
    });
  }

  private async loadAll(): Promise<JournalEntry[]> {
    const ids = await this.redis.zrange(this.orderKey, '0', '-1');
    if (!ids.length) return [];
    const raws = await this.redis.hmget(this.entriesKey, ...ids);
    const out: JournalEntry[] = [];
    for (const raw of raws) {
      if (!raw) continue;
      try {
        const e = JSON.parse(raw) as JournalEntry & { _bytes?: number };
        delete e._bytes;
        out.push(e);
      } catch {
        /* skip corrupt */
      }
    }
    return out;
  }

  async page(filter: JournalPageFilter = {}) {
    return this.run(async () => {
      let out = await this.loadAll();
      this._size = out.length;
      if (filter.unmatched) out = out.filter((e) => e.matchedBy === 'miss');
      if (filter.matchedBy) out = out.filter((e) => e.matchedBy === filter.matchedBy);
      if (filter.since !== undefined) out = out.filter((e) => e.ts >= filter.since!);
      if (filter.beforeSeq !== undefined) out = out.filter((e) => e.seq < filter.beforeSeq!);
      const limit = Math.min(Math.max(1, filter.limit ?? 1000), this.limits.maxEntries);
      return { entries: out.slice(-limit), more: out.length > limit };
    });
  }

  async verify(req: VerifyRequest, now = Date.now()): Promise<VerifyResult> {
    return this.run(async () => {
      const entries = await this.loadAll();
      this._size = entries.length;
      const view: JournalVerifyView = {
        epoch: this._epoch,
        epochStartedAt: this._epochStartedAt,
        hasPriorEpoch: this.priorEpoch,
        limits: this.limits,
        all: () => entries,
        secretHeaderHmac: (n: string, v: string) => this.secretHeaderHmac(n, v)
      };
      return verifyJournal(view, req, now);
    });
  }

  async reset() {
    return this.run(async () => {
      await this.redis.del(this.entriesKey, this.orderKey);
      // Keep epoch (matches RequestJournal.reset); clear counters.
      await this.redis.hset(this.metaKey, {
        epoch: this._epoch,
        startedAt: String(this._epochStartedAt),
        seq: '0',
        bytes: '0',
        priorEpoch: '0'
      });
      this._size = 0;
      this._bytes = 0;
      this.priorEpoch = false;
      return { epoch: this._epoch };
    });
  }

  markPriorEpoch() {
    this.priorEpoch = true;
    void this.redis.hset(this.metaKey, 'priorEpoch', '1').catch(() => undefined);
  }

  async close() {
    this.redis.disconnect();
  }
}
