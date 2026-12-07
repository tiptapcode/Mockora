import { Redis } from 'ioredis';
import { log } from '../ops/logger.js';

export type RuntimeRegistration = {
  environmentId: string;
  host: string;
  port: number;
  podId: string;
  /** A2: the lease holder identity (unique per process). */
  instanceId?: string;
  /** A2: the owner's API base, for admin calls that must run on the owner. */
  apiBase?: string;
  /** A2: fencing token of the lease this registration was made under. */
  token?: number;
  updatedAt: string;
};

const KEY = (id: string) => `mockora:runtime:${id}`;
/** A2: environments that should be running somewhere (takeover candidates). */
const DESIRED = 'mockora:runtime:desired';
const CONTROL = 'mockora:runtime:control';
const TTL_SEC = 60 * 60 * 6;

export type RuntimeControl = { type: 'stop'; environmentId: string; from: string };

/**
 * Advertises which pod owns a running mock so the gateway can proxy cross-pod.
 * Falls back to local-only map when Redis is unavailable.
 */
export class RuntimeRegistry {
  private local = new Map<string, RuntimeRegistration>();
  private redis: Redis | null = null;
  private sub: Redis | null = null;
  private controlHandlers = new Set<(msg: RuntimeControl) => void>();
  instanceId = '';
  readonly podId =
    process.env.POD_NAME ||
    process.env.HOSTNAME ||
    `pod-${Math.random().toString(36).slice(2, 8)}`;

  get shared() {
    return this.redis !== null;
  }

  async start() {
    if (!process.env.REDIS_URL) return;
    try {
      this.redis = new Redis(process.env.REDIS_URL);
      this.sub = new Redis(process.env.REDIS_URL);
      // Partitions are expected (E4); log once per error instead of crashing loud
      for (const c of [this.redis, this.sub]) {
        c.on('error', (err) => log.warn('runtime_registry.redis_error', { error: err.message }));
      }
      await this.sub.subscribe(CONTROL);
      this.sub.on('message', (_ch, raw) => {
        try {
          const msg = JSON.parse(raw) as RuntimeControl;
          for (const h of this.controlHandlers) h(msg);
        } catch {
          /* ignore malformed control messages */
        }
      });
      log.info('runtime_registry.redis', { podId: this.podId });
    } catch (err) {
      log.warn('runtime_registry.redis_failed', {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  onControl(handler: (msg: RuntimeControl) => void) {
    this.controlHandlers.add(handler);
  }

  async publishControl(msg: RuntimeControl) {
    if (this.redis) await this.redis.publish(CONTROL, JSON.stringify(msg));
  }

  private host() {
    return process.env.MOCKORA_POD_HOST || process.env.POD_IP || '127.0.0.1';
  }

  async register(environmentId: string, port: number, token?: number) {
    const host = this.host();
    const entry: RuntimeRegistration = {
      environmentId,
      host,
      port,
      podId: this.podId,
      instanceId: this.instanceId || undefined,
      apiBase: `http://${host}:${process.env.PORT || '4000'}`,
      token,
      updatedAt: new Date().toISOString()
    };
    this.local.set(environmentId, entry);
    if (this.redis) {
      await this.redis
        .multi()
        .set(KEY(environmentId), JSON.stringify(entry), 'EX', TTL_SEC)
        .sadd(DESIRED, environmentId)
        .exec();
    }
    return entry;
  }

  /** Explicit stop / delete: nobody should run it any more. */
  async unregister(environmentId: string) {
    this.local.delete(environmentId);
    if (this.redis) {
      await this.redis.multi().del(KEY(environmentId)).srem(DESIRED, environmentId).exec();
    }
  }

  /** Lost or released the lease but the environment should keep running elsewhere. */
  forgetLocal(environmentId: string) {
    this.local.delete(environmentId);
  }

  async desired(): Promise<string[]> {
    if (!this.redis) return [];
    return this.redis.smembers(DESIRED);
  }

  async isDesired(environmentId: string) {
    if (!this.redis) return this.local.has(environmentId);
    return (await this.redis.sismember(DESIRED, environmentId)) === 1;
  }

  async resolve(environmentId: string): Promise<RuntimeRegistration | null> {
    const local = this.local.get(environmentId);
    if (local) return local;
    if (!this.redis) return null;
    const raw = await this.redis.get(KEY(environmentId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RuntimeRegistration;
    } catch {
      return null;
    }
  }

  listLocal() {
    return [...this.local.values()];
  }

  async close() {
    this.sub?.disconnect();
    this.redis?.disconnect();
  }
}
