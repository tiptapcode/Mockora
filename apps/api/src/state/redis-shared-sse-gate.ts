import { Redis } from 'ioredis';
import { AuthorityUnavailableError, type SharedSseGate } from '@mockora/runtime';
import { log } from '../ops/logger.js';

const ACQUIRE_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local n = tonumber(redis.call('GET', key) or '0')
if n >= limit then
  return {'limit', tostring(n)}
end
n = redis.call('INCR', key)
redis.call('EXPIRE', key, 86400)
return {'ok', tostring(n)}
`;

const RELEASE_LUA = `
local key = KEYS[1]
local n = tonumber(redis.call('GET', key) or '0')
if n <= 0 then
  redis.call('SET', key, '0')
  redis.call('EXPIRE', key, 86400)
  return '0'
end
n = redis.call('DECR', key)
if n < 0 then
  redis.call('SET', key, '0')
  n = 0
end
redis.call('EXPIRE', key, 86400)
return tostring(n)
`;

type RedisSseGateOptions = {
  url: string;
  environmentId: string;
  prefix?: string;
  commandTimeoutMs?: number;
};

/**
 * Cluster-wide SSE concurrent-stream counter. Fail-closed on Redis errors.
 * TTL safety valve (24h) so a crashed pod cannot leak the counter forever.
 */
export class RedisSharedSseGate implements SharedSseGate {
  readonly kind = 'redis' as const;
  private redis: Redis;
  private key: string;
  private readyPromise: Promise<void>;
  private connectTimeoutMs: number;

  constructor(opts: RedisSseGateOptions) {
    const prefix = opts.prefix ?? 'mockora:auth';
    this.key = `${prefix}:{${opts.environmentId}}:sse:open`;
    this.connectTimeoutMs = Math.max(opts.commandTimeoutMs ?? 1_000, 200);
    this.redis = new Redis(opts.url, {
      enableOfflineQueue: false,
      commandTimeout: opts.commandTimeoutMs ?? 1_000,
      maxRetriesPerRequest: 1,
      lazyConnect: false,
      connectTimeout: this.connectTimeoutMs
    });
    this.redis.on('error', (err) =>
      log.warn('redis_sse_gate.error', { environmentId: opts.environmentId, error: err.message })
    );
    this.readyPromise = this.waitConnected().catch((err) => {
      log.warn('redis_sse_gate.init_failed', {
        environmentId: opts.environmentId,
        error: err instanceof Error ? err.message : String(err)
      });
    });
  }

  private async waitConnected() {
    if (this.redis.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Redis SSE gate connect timeout')), this.connectTimeoutMs);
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
        err instanceof Error ? err.message : 'Redis SSE gate unavailable',
        2
      );
    }
  }

  async tryAcquire(limit: number): Promise<'ok' | 'limit'> {
    return this.run(async () => {
      const result = (await this.redis.eval(ACQUIRE_LUA, 1, this.key, String(limit))) as string[];
      return result[0] === 'ok' ? 'ok' : 'limit';
    });
  }

  async release() {
    return this.run(async () => {
      await this.redis.eval(RELEASE_LUA, 1, this.key);
    });
  }

  async close() {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}
