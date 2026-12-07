import { Redis } from 'ioredis';
import {
  dedupeEntries,
  isStateSnapshot,
  type BackupMeta,
  type BackupSnapshot,
  type RuntimeBackend
} from '@mockora/runtime';
import { JOURNAL_LIMITS, type JournalEntry, type RuntimeStateSnapshot } from '@mockora/shared';
import { log } from './ops/logger.js';

const DAY_S = 24 * 60 * 60;

/**
 * RB-1: server-mode backup. Journal entries go to one Redis stream per
 * environment (XADD MAXLEN ~10000, 24 h TTL), trimmed to the live ring so
 * the 64 MB cap holds too (RB-4). Scenario/sequence state and the owner
 * meta go in one hash per environment. The connection has no offline queue
 * and a short timeout: a partition fails a flush fast and serving never
 * waits (RB-5 / B8).
 */
export class RedisRuntimeBackend implements RuntimeBackend {
  readonly kind = 'redis' as const;
  private redis: Redis;
  /** stream id of each entry written by this instance (for MINID trimming) */
  private streamIds = new Map<string, Map<string, string>>();

  constructor(
    url: string,
    private prefix = 'mockora:rt'
  ) {
    this.redis = new Redis(url, {
      enableOfflineQueue: false,
      commandTimeout: 1_000,
      maxRetriesPerRequest: 1,
      lazyConnect: false
    });
    this.redis.on('error', (err) => log.warn('runtime_backup.redis_error', { error: err.message }));
  }

  private keys(environmentId: string) {
    return { stream: `${this.prefix}:{${environmentId}}:journal`, hash: `${this.prefix}:{${environmentId}}:state` };
  }

  async ready() {
    if (this.redis.status === 'ready') return;
    await new Promise<void>((resolve) => {
      this.redis.once('ready', () => resolve());
      setTimeout(resolve, 3000).unref();
    });
  }

  async load(environmentId: string): Promise<BackupSnapshot> {
    const { stream, hash } = this.keys(environmentId);
    const warnings: string[] = [];
    const [rows, fields] = await Promise.all([
      this.redis.xrange(stream, '-', '+', 'COUNT', JOURNAL_LIMITS.maxEntries * 2),
      this.redis.hgetall(hash)
    ]);
    const ids = new Map<string, string>();
    const entries: JournalEntry[] = [];
    let corrupt = 0;
    for (const [streamId, kv] of rows) {
      const raw = kv[kv.indexOf('e') + 1];
      try {
        const e = JSON.parse(String(raw)) as JournalEntry;
        if (typeof e?.id !== 'string' || typeof e.epoch !== 'string' || typeof e.ts !== 'number') throw new Error('bad');
        entries.push(e);
        if (!ids.has(e.id)) ids.set(e.id, streamId);
      } catch {
        corrupt += 1;
      }
    }
    if (corrupt) {
      // RB-5: the backup is a disposable cache; drop it and warn
      await this.redis.rename(stream, `${stream}.corrupt`).catch(() => undefined);
      warnings.push(`${corrupt} corrupt journal entries in Redis; stream renamed to .corrupt`);
      entries.length = 0;
      ids.clear();
    }
    this.streamIds.set(environmentId, ids);
    let meta: BackupMeta | null = null;
    let state: RuntimeStateSnapshot | null = null;
    try {
      if (fields.meta) meta = JSON.parse(fields.meta) as BackupMeta;
    } catch {
      meta = { epoch: 'unknown', startedAt: 0 };
      warnings.push('corrupt runtime meta in Redis');
    }
    try {
      if (fields.state) {
        const parsed = JSON.parse(fields.state) as unknown;
        if (!isStateSnapshot(parsed)) throw new Error('bad state');
        state = parsed;
      }
    } catch {
      await this.redis.hdel(hash, 'state').catch(() => undefined);
      warnings.push('corrupt scenario/sequence state in Redis; discarded');
    }
    if (corrupt && !meta) meta = { epoch: 'unknown', startedAt: 0 };
    return { meta, entries: dedupeEntries(entries), state, warnings };
  }

  async writeMeta(environmentId: string, meta: BackupMeta) {
    const { hash } = this.keys(environmentId);
    await this.redis.multi().hset(hash, 'meta', JSON.stringify(meta)).expire(hash, DAY_S).exec();
  }

  async appendEntries(environmentId: string, entries: JournalEntry[], retained: JournalEntry[]) {
    if (!entries.length) return;
    const { stream } = this.keys(environmentId);
    const ids = this.streamIds.get(environmentId) ?? new Map<string, string>();
    this.streamIds.set(environmentId, ids);
    const pipe = this.redis.pipeline();
    for (const e of entries) {
      pipe.xadd(stream, 'MAXLEN', '~', String(JOURNAL_LIMITS.maxEntries), '*', 'e', JSON.stringify(e));
    }
    pipe.expire(stream, DAY_S);
    const results = (await pipe.exec()) ?? [];
    entries.forEach((e, i) => {
      const [err, id] = results[i] ?? [];
      if (!err && typeof id === 'string' && !ids.has(e.id)) ids.set(e.id, id);
    });
    // RB-4: keep the stream within the live ring (byte cap and 24 h included)
    const oldest = retained[0];
    const minId = oldest ? ids.get(oldest.id) : undefined;
    if (minId) {
      await this.redis.xtrim(stream, 'MINID', minId);
      const keep = new Set(retained.map((r) => r.id));
      for (const k of ids.keys()) if (!keep.has(k)) ids.delete(k);
    }
  }

  async writeState(environmentId: string, state: string) {
    const { hash } = this.keys(environmentId);
    await this.redis.multi().hset(hash, 'state', state).expire(hash, DAY_S).exec();
  }

  async clearJournal(environmentId: string) {
    await this.redis.del(this.keys(environmentId).stream);
    this.streamIds.delete(environmentId);
  }

  async clearState(environmentId: string) {
    await this.redis.hdel(this.keys(environmentId).hash, 'state');
  }

  async remove(environmentId: string) {
    const { stream, hash } = this.keys(environmentId);
    await this.redis.del(stream, hash, `${stream}.corrupt`);
    this.streamIds.delete(environmentId);
  }

  async close() {
    this.redis.disconnect();
  }
}
