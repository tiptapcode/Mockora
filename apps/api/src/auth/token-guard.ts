import { log } from '../ops/logger.js';
import { DEFAULT_REDACTED_REQUEST_HEADERS, isSensitiveHeader } from '@mockora/shared';
import type { ApiTokenScope, EnvironmentDefinition } from '@mockora/shared';

const TRAFFIC_FIELDS = ['trafficMode', 'cassetteTargetBaseUrl', 'cassetteMatchMode'] as const;

/**
 * Route-policy `refine` for PUT /api/environments/:id: `traffic` when it
 * changes the traffic mode or cassette target; `destructive` when it drops
 * a folder or a route.
 */
export function envUpdateScopes(b: Record<string, unknown>, current: EnvironmentDefinition | null): ApiTokenScope[] {
  const scopes: ApiTokenScope[] = [];
  if (!current) return scopes;
  const cur = current as unknown as Record<string, unknown>;
  if (TRAFFIC_FIELDS.some((f) => f in b && b[f] !== (cur[f] ?? (f === 'trafficMode' ? 'mock' : undefined)))) {
    scopes.push('traffic');
  }
  // R2: replacing the data buckets wholesale is destructive for every principal
  if ('data' in b && JSON.stringify(b.data ?? []) !== JSON.stringify(cur.data ?? [])) {
    scopes.push('destructive');
    return scopes;
  }
  const ids = (v: unknown) =>
    new Set(Array.isArray(v) ? v.map((x) => (x as { id?: string })?.id).filter(Boolean) : []);
  for (const key of ['folders', 'routes'] as const) {
    if (!Array.isArray(b[key])) continue;
    const next = ids(b[key]);
    if ([...ids(cur[key])].some((id) => !next.has(id))) {
      scopes.push('destructive');
      break;
    }
  }
  return scopes;
}

/** Route-policy `refine` for POST /api/environments: `traffic` when it starts in record/replay. */
export function envCreateScopes(b: Record<string, unknown>): ApiTokenScope[] {
  return (b.trafficMode && b.trafficMode !== 'mock') || b.cassetteTargetBaseUrl ? ['traffic'] : [];
}

/** R3-2: a header whose value the journal redacts, or that looks secret. */
export function isSecretHeaderName(name: string): boolean {
  const n = name.toLowerCase();
  const extra = (process.env.MOCKORA_REDACT_HEADERS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return DEFAULT_REDACTED_REQUEST_HEADERS.includes(n) || extra.includes(n) || isSensitiveHeader(n);
}

/** A matcher value that is the redaction marker itself (any case, any spacing). */
export function isRedactedLiteral(v: unknown): boolean {
  return typeof v === 'string' && v.trim().toLowerCase() === '[redacted]';
}

/**
 * R3-2: verify matchers that compare a secret header's VALUE (an equality
 * oracle on the secret). Presence-only matchers (`true` / `false`) are not.
 */
export function secretValueMatchers(b: Record<string, unknown>): string[] {
  const h = b.headers;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return [];
  return Object.entries(h as Record<string, unknown>)
    .filter(([k, v]) => typeof v !== 'boolean' && isSecretHeaderName(k))
    .map(([k]) => k.toLowerCase());
}

/** Route-policy `refine` for verify: a secret header value matcher needs `write`. */
export function verifyScopes(b: Record<string, unknown>): ApiTokenScope[] {
  return secretValueMatchers(b).length ? ['write'] : [];
}

/** S-7: fixed 60 s sliding window of writes per token. */
/** Minimal ioredis surface the limiter needs (tests pass a fake). */
export type RedisEval = {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
};

/**
 * S-7 sliding window in one Redis sorted set per token (D10). Uses the
 * Redis clock so every API instance agrees on the window.
 */
const SLIDING_WINDOW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local win = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local want = tonumber(ARGV[4] or '1')
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - win)
local n = redis.call('ZCARD', KEYS[1])
if n + want > limit then
  local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  if not first[2] then return math.max(1, math.ceil(win / 1000)) end
  return math.max(1, math.ceil((tonumber(first[2]) + win - now) / 1000))
end
for i = 1, want do
  redis.call('ZADD', KEYS[1], now, ARGV[3] .. ':' .. i)
end
redis.call('PEXPIRE', KEYS[1], win)
return 0
`;

/**
 * S-7 / D10: per-token write limit. Server mode with REDIS_URL shares one
 * window across instances; desktop (and any Redis error) uses this process.
 */
export class TokenWriteLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private limit = Number(process.env.MOCKORA_TOKEN_WRITE_LIMIT ?? 30),
    private windowMs = Number(process.env.MOCKORA_TOKEN_WRITE_WINDOW_MS ?? 10_000),
    private redis: RedisEval | null = null
  ) {}

  get shared() {
    return Boolean(this.redis);
  }

  /**
   * Resolves 0 when allowed, else the seconds to wait. `n` slots are taken
   * all or nothing (L4: a refused batch spends none).
   */
  async take(tokenId: string, n = 1): Promise<number> {
    if (this.redis) {
      try {
        const wait = await this.redis.eval(
          SLIDING_WINDOW,
          1,
          `mockora:ratelimit:token:${tokenId}`,
          this.windowMs,
          this.limit,
          `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          n
        );
        return Number(wait) || 0;
      } catch (err) {
        log.warn('ratelimit.redis_failed', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return this.takeLocal(tokenId, Date.now(), n);
  }

  /** Per-process window (desktop, tests, Redis fallback). */
  takeLocal(tokenId: string, now = Date.now(), n = 1): number {
    const list = (this.hits.get(tokenId) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length + n > this.limit) {
      this.hits.set(tokenId, list);
      return Math.max(1, Math.ceil(((list[0] ?? now) + this.windowMs - now) / 1000));
    }
    for (let i = 0; i < n; i++) list.push(now);
    this.hits.set(tokenId, list);
    return 0;
  }
}

/** Env fields a share may never set through PUT /api/environments/:id (wholesale replaces, tokens; tls is a fixed field below, like proxy, host and port). */
const SHARE_DENIED_ENV_FIELDS = ['data', 'callbacks', 'envToken', 'token', 'workspaceId'];

/**
 * Outbound settings a share may not change: where the mock listens and where
 * it sends traffic (proxy target, hostname, port, TLS). Sending the current
 * value back unchanged is fine (Studio saves whole settings objects).
 */
const SHARE_FIXED_ENV_FIELDS = ['proxy', 'hostname', 'port', 'tls'] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Forward-mutate origin URL of every response, by response id. */
function forwardOrigins(routes: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(routes)) return out;
  for (const r of routes) {
    const responses = (r as { responses?: unknown })?.responses;
    if (!Array.isArray(responses)) continue;
    for (const resp of responses) {
      const id = (resp as { id?: unknown })?.id;
      const url = (resp as { forwardMutate?: { originBaseUrl?: unknown } })?.forwardMutate?.originBaseUrl;
      if (typeof id === 'string') out.set(id, typeof url === 'string' ? url.trim() : '');
    }
  }
  return out;
}

/** True when the routes in a body set or change a forward-mutate origin URL. */
function changesForwardUrl(routes: unknown, current: EnvironmentDefinition | null): boolean {
  const before = forwardOrigins(current?.routes ?? []);
  for (const [id, url] of forwardOrigins(routes)) {
    if (url && url !== (before.get(id) ?? '')) return true;
  }
  return false;
}

/** SH-3: share raise filter for PUT /api/environments/:id. */
export function shareEnvUpdate(b: Record<string, unknown>, current: EnvironmentDefinition | null = null): boolean {
  if (SHARE_DENIED_ENV_FIELDS.some((f) => f in b)) return false;
  const cur = (current ?? {}) as unknown as Record<string, unknown>;
  if (SHARE_FIXED_ENV_FIELDS.some((f) => f in b && !same(b[f], cur[f]))) return false;
  return !('routes' in b && changesForwardUrl(b.routes, current));
}

/** SH-3: share raise filter for POST / PUT of one route: no new forward-mutate origin URL. */
export function shareRouteWrite(b: Record<string, unknown>, current: EnvironmentDefinition | null = null): boolean {
  return !changesForwardUrl([b], current);
}
