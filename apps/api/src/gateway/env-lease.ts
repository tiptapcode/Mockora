import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Redis } from 'ioredis';
import { log } from '../ops/logger.js';

/**
 * A2 / E4: one owner per environment through a Redis lease.
 *
 * - `SET mockora:lease:<env> <instance>|<token> NX PX ttl`; the fencing token
 *   comes from `INCR mockora:fence:<env>`, so every new owner has a larger one.
 * - Renewed every `renewMs` with a compare-and-PEXPIRE script (only the holder
 *   can extend it).
 * - Self-fencing: an owner stops serving at (time the last successful renew
 *   was SENT) + ttl - margin. Redis expires the key no earlier than ttl after
 *   that send, so the old owner is out before anyone can take over: never two
 *   owners at once (EN-41). A renew that finds the key gone or held by someone
 *   else fences immediately.
 * - Without Redis (desktop, single instance) every acquire succeeds locally.
 */
/**
 * N-7: local lease deadlines use a monotonic clock, so an NTP step (or any
 * wall-clock change) can never extend how long this instance serves.
 */
export const monotonicNow = () => performance.now();

export const LEASE_TTL_MS = 10_000;
export const LEASE_RENEW_MS = 3_000;
export const LEASE_FENCE_MARGIN_MS = 2_000;

const LEASE_KEY = (id: string) => `mockora:lease:${id}`;
const FENCE_KEY = (id: string) => `mockora:fence:${id}`;

const RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`;

const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export type LeaseHolder = { instanceId: string; token: number; ttlMs: number };

export class LeaseHeldError extends Error {
  readonly status = 409;
  readonly reason = 'lease_held';
  constructor(
    readonly environmentId: string,
    readonly holder: LeaseHolder
  ) {
    super('Environment is running on another instance (lease is live)');
    this.name = 'LeaseHeldError';
  }
}

type Held = {
  token: number;
  value: string;
  /** Serve only while monotonicNow() < validUntil (N-7: never the wall clock). */
  validUntil: number;
  timer: NodeJS.Timeout;
};

export type LeaseOptions = {
  ttlMs?: number;
  renewMs?: number;
  fenceMarginMs?: number;
  instanceId?: string;
};

export class EnvLeaseManager {
  readonly ttlMs: number;
  readonly renewMs: number;
  readonly marginMs: number;
  /** Unique per process: a restarted pod with the same name is a new holder. */
  readonly instanceId: string;
  private redis: Redis | null = null;
  private held = new Map<string, Held>();
  private watchdog: NodeJS.Timeout | null = null;
  private localToken = 0;
  private lostHandler: (environmentId: string, reason: string) => void = () => undefined;

  constructor(opts: LeaseOptions = {}) {
    this.ttlMs = opts.ttlMs ?? LEASE_TTL_MS;
    this.renewMs = opts.renewMs ?? LEASE_RENEW_MS;
    this.marginMs = opts.fenceMarginMs ?? LEASE_FENCE_MARGIN_MS;
    this.instanceId = opts.instanceId ?? `inst-${randomBytes(6).toString('hex')}`;
  }

  get enabled() {
    return this.redis !== null;
  }

  /** N-2: false while the lease connection is down (health reports degraded). */
  redisReady() {
    return this.redis === null || this.redis.status === 'ready';
  }

  /** Dedicated connection: no offline queue, short command timeout, so a
   *  partition fails renews fast instead of queueing them. */
  connect(url: string | undefined) {
    if (!url) return;
    this.redis = new Redis(url, {
      enableOfflineQueue: false,
      commandTimeout: Math.max(500, Math.floor(this.renewMs / 2)),
      maxRetriesPerRequest: 1,
      lazyConnect: false
    });
    this.redis.on('error', (err) => {
      log.warn('lease.redis_error', { error: err.message });
    });
  }

  async ready() {
    const redis = this.redis;
    if (!redis || redis.status === 'ready') return;
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      redis.once('ready', done);
      setTimeout(done, 3000).unref();
    });
  }

  onLost(handler: (environmentId: string, reason: string) => void) {
    this.lostHandler = handler;
  }

  /** True while this instance may serve the environment. */
  isServing(environmentId: string) {
    if (!this.redis) return true;
    const h = this.held.get(environmentId);
    return Boolean(h && monotonicNow() < h.validUntil);
  }

  tokenOf(environmentId: string): number | undefined {
    return this.held.get(environmentId)?.token;
  }

  async holder(environmentId: string): Promise<LeaseHolder | null> {
    if (!this.redis) return null;
    const [raw, ttl] = await Promise.all([
      this.redis.get(LEASE_KEY(environmentId)),
      this.redis.pttl(LEASE_KEY(environmentId))
    ]);
    if (!raw) return null;
    const [instanceId, token] = raw.split('|');
    return { instanceId: instanceId ?? '', token: Number(token), ttlMs: Math.max(0, ttl) };
  }

  /** Acquire or confirm the lease; throws LeaseHeldError when someone else holds it. */
  async acquire(environmentId: string): Promise<{ token: number }> {
    if (!this.redis) {
      return { token: ++this.localToken };
    }
    const mine = this.held.get(environmentId);
    if (mine && this.isServing(environmentId)) return { token: mine.token };
    const current = await this.holder(environmentId);
    if (current && current.instanceId !== this.instanceId) {
      throw new LeaseHeldError(environmentId, current);
    }
    const token = await this.redis.incr(FENCE_KEY(environmentId));
    const value = `${this.instanceId}|${token}`;
    const sentAt = monotonicNow();
    const ok = await this.redis.set(LEASE_KEY(environmentId), value, 'PX', this.ttlMs, 'NX');
    if (ok !== 'OK') {
      const other = await this.holder(environmentId);
      throw new LeaseHeldError(
        environmentId,
        other ?? { instanceId: 'unknown', token: 0, ttlMs: this.ttlMs }
      );
    }
    this.track(environmentId, token, value, sentAt);
    log.info('lease.acquired', { environmentId, token, instanceId: this.instanceId });
    return { token };
  }

  private track(environmentId: string, token: number, value: string, sentAt: number) {
    const prev = this.held.get(environmentId);
    if (prev) clearInterval(prev.timer);
    const timer = setInterval(() => void this.renew(environmentId), this.renewMs);
    timer.unref();
    this.held.set(environmentId, {
      token,
      value,
      validUntil: sentAt + this.ttlMs - this.marginMs,
      timer
    });
    this.ensureWatchdog();
  }

  private ensureWatchdog() {
    if (this.watchdog) return;
    const tick = Math.max(50, Math.min(250, Math.floor(this.marginMs / 4)));
    this.watchdog = setInterval(() => {
      const now = monotonicNow();
      for (const [id, h] of this.held) {
        if (now >= h.validUntil) this.lose(id, 'renew_timeout');
      }
    }, tick);
    this.watchdog.unref();
  }

  private async renew(environmentId: string) {
    const h = this.held.get(environmentId);
    if (!h || !this.redis) return;
    const sentAt = monotonicNow();
    try {
      const res = await this.redis.eval(
        RENEW_SCRIPT,
        1,
        LEASE_KEY(environmentId),
        h.value,
        String(this.ttlMs)
      );
      if (this.held.get(environmentId) !== h) return;
      if (Number(res) === 1) {
        h.validUntil = sentAt + this.ttlMs - this.marginMs;
      } else {
        this.lose(environmentId, 'lease_lost');
      }
    } catch (err) {
      // Keep the old deadline; the watchdog fences when it passes.
      log.warn('lease.renew_failed', {
        environmentId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private lose(environmentId: string, reason: string) {
    const h = this.held.get(environmentId);
    if (!h) return;
    clearInterval(h.timer);
    this.held.delete(environmentId);
    log.warn('lease.self_fenced', { environmentId, reason, token: h.token });
    try {
      this.lostHandler(environmentId, reason);
    } catch {
      /* handler errors must not break the watchdog */
    }
  }

  /** Give the lease up (stop / shutdown). Only deletes the key if still ours. */
  async release(environmentId: string) {
    const h = this.held.get(environmentId);
    if (!h) return;
    clearInterval(h.timer);
    this.held.delete(environmentId);
    if (!this.redis) return;
    try {
      await this.redis.eval(RELEASE_SCRIPT, 1, LEASE_KEY(environmentId), h.value);
    } catch (err) {
      log.warn('lease.release_failed', {
        environmentId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  heldIds() {
    return [...this.held.keys()];
  }

  async close() {
    for (const id of this.heldIds()) await this.release(id);
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.redis?.disconnect();
    this.redis = null;
  }
}
