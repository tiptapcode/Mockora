import { Redis } from 'ioredis';
import {
  AuthorityUnavailableError,
  type CrudRequest,
  type CrudResult,
  type SharedBucketStore
} from '@mockora/runtime';
import { log } from '../ops/logger.js';

/**
 * Atomic CRUD against a Redis hash field (bucketId → JSON array).
 * ARGV: method, id, bodyJson, newId (for POST)
 * Returns JSON { statusCode, body }
 */
const CRUD_LUA = `
local key = KEYS[1]
local bucketId = ARGV[1]
local method = ARGV[2]
local idParam = ARGV[3]
local bodyRaw = ARGV[4]
local newId = ARGV[5]

local raw = redis.call('HGET', key, bucketId)
local items = {}
if raw then
  local ok, parsed = pcall(cjson.decode, raw)
  if ok and type(parsed) == 'table' then
    if #parsed > 0 or next(parsed) == nil then
      items = parsed
    else
      for _, v in pairs(parsed) do table.insert(items, v) end
    end
  end
end

local function encode(status, body)
  return cjson.encode({ statusCode = status, body = body })
end

local function find_idx(id)
  for i, item in ipairs(items) do
    if item and tostring(item.id) == tostring(id) then return i end
  end
  return nil
end

if method == 'GET' and (idParam == nil or idParam == '') then
  return encode(200, items)
end

if method == 'GET' and idParam ~= '' then
  local idx = find_idx(idParam)
  if not idx then return encode(404, { error = 'Not found' }) end
  return encode(200, items[idx])
end

if method == 'POST' then
  local body = cjson.null
  if bodyRaw and bodyRaw ~= '' then
    local ok, parsed = pcall(cjson.decode, bodyRaw)
    if ok then body = parsed else body = bodyRaw end
  end
  local item
  if type(body) == 'table' then
    item = { id = newId }
    for k, v in pairs(body) do item[k] = v end
  else
    item = { id = newId, value = body }
  end
  table.insert(items, item)
  redis.call('HSET', key, bucketId, cjson.encode(items))
  return encode(201, item)
end

if (method == 'PUT' or method == 'PATCH') and idParam ~= '' then
  local idx = find_idx(idParam)
  if not idx then return encode(404, { error = 'Not found' }) end
  local patch = {}
  if bodyRaw and bodyRaw ~= '' then
    local ok, parsed = pcall(cjson.decode, bodyRaw)
    if ok and type(parsed) == 'table' then
      patch = parsed
    else
      patch = { value = bodyRaw }
    end
  end
  local cur = items[idx]
  local next = {}
  for k, v in pairs(cur) do next[k] = v end
  for k, v in pairs(patch) do next[k] = v end
  next.id = cur.id
  items[idx] = next
  redis.call('HSET', key, bucketId, cjson.encode(items))
  return encode(200, next)
end

if method == 'DELETE' and idParam ~= '' then
  local idx = find_idx(idParam)
  if not idx then return encode(404, { error = 'Not found' }) end
  local next = {}
  for i, item in ipairs(items) do
    if i ~= idx then table.insert(next, item) end
  end
  redis.call('HSET', key, bucketId, cjson.encode(next))
  return encode(204, cjson.null)
end

return encode(405, { error = 'Method not allowed' })
`;

const SEED_LUA = `
local key = KEYS[1]
redis.call('DEL', key)
local n = #ARGV
local i = 1
while i <= n do
  redis.call('HSET', key, ARGV[i], ARGV[i + 1])
  i = i + 2
end
return 'ok'
`;

type RedisBucketOptions = {
  url: string;
  environmentId: string;
  prefix?: string;
  commandTimeoutMs?: number;
};

/**
 * Redis-backed CRUD buckets: mutations are globally visible across pods.
 * Fail-closed on Redis errors (AuthorityUnavailableError).
 */
export class RedisSharedBucketStore implements SharedBucketStore {
  readonly kind = 'redis' as const;
  private redis: Redis;
  private key: string;
  private readyPromise: Promise<void>;
  private connectTimeoutMs: number;

  constructor(opts: RedisBucketOptions) {
    const prefix = opts.prefix ?? 'mockora:auth';
    this.key = `${prefix}:{${opts.environmentId}}:buckets`;
    this.connectTimeoutMs = Math.max(opts.commandTimeoutMs ?? 1_000, 200);
    this.redis = new Redis(opts.url, {
      enableOfflineQueue: false,
      commandTimeout: opts.commandTimeoutMs ?? 1_000,
      maxRetriesPerRequest: 1,
      lazyConnect: false,
      connectTimeout: this.connectTimeoutMs
    });
    this.redis.on('error', (err) =>
      log.warn('redis_buckets.error', { environmentId: opts.environmentId, error: err.message })
    );
    this.readyPromise = this.waitConnected().catch((err) => {
      log.warn('redis_buckets.init_failed', {
        environmentId: opts.environmentId,
        error: err instanceof Error ? err.message : String(err)
      });
    });
  }

  private async waitConnected() {
    if (this.redis.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Redis buckets connect timeout')), this.connectTimeoutMs);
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
        err instanceof Error ? err.message : 'Redis buckets unavailable',
        2
      );
    }
  }

  async seed(fromDefinition: Record<string, unknown>, opts?: { force?: boolean }) {
    return this.run(async () => {
      if (!opts?.force) {
        const exists = await this.redis.exists(this.key);
        if (exists) return;
      }
      const args: string[] = [];
      for (const [id, value] of Object.entries(fromDefinition)) {
        args.push(id, JSON.stringify(value ?? []));
      }
      if (args.length === 0) {
        await this.redis.del(this.key);
        return;
      }
      await this.redis.eval(SEED_LUA, 1, this.key, ...args);
    });
  }

  async ensureBucket(bucketId: string) {
    return this.run(async () => {
      const exists = await this.redis.hexists(this.key, bucketId);
      if (!exists) await this.redis.hset(this.key, bucketId, '[]');
    });
  }

  async handle(bucketId: string, req: CrudRequest): Promise<CrudResult> {
    return this.run(async () => {
      const newId = crypto.randomUUID();
      const bodyJson =
        req.body === undefined
          ? ''
          : typeof req.body === 'string'
            ? JSON.stringify(req.body)
            : JSON.stringify(req.body);
      const raw = (await this.redis.eval(
        CRUD_LUA,
        1,
        this.key,
        bucketId,
        req.method.toUpperCase(),
        req.id ?? '',
        bodyJson,
        newId
      )) as string;
      const parsed = JSON.parse(raw) as { statusCode: number; body: unknown };
      return {
        statusCode: parsed.statusCode,
        body: parsed.body === null ? null : parsed.body
      };
    });
  }

  async snapshot(): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const all = await this.redis.hgetall(this.key);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(all)) {
        try {
          out[k] = JSON.parse(v);
        } catch {
          out[k] = [];
        }
      }
      return out;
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
