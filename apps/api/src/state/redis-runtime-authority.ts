import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { Redis } from 'ioredis';
import {
  AuthorityEpochMismatchError,
  AuthorityUnavailableError,
  CassetteSession,
  nextRandom,
  planPick,
  seedOf,
  type AuthorityMetrics,
  type FailedCheck,
  type ReplayConsumeInput,
  type ReplayConsumeResult,
  type RoutePick,
  type RuntimeStateAuthority
} from '@mockora/runtime';
import {
  RUNTIME_STATE_MAX_BYTES,
  SCENARIO_STARTED,
  type CassetteInteraction,
  type RouteDefinition,
  type RuntimeStateSnapshot
} from '@mockora/shared';
import { log } from '../ops/logger.js';

/** Default per-env in-flight Redis ops before shedding with 503. */
const DEFAULT_ADMISSION = 64;

const ADVANCE_SEQ = `
local key = KEYS[1]
local expectEpoch = ARGV[1]
local routeId = ARGV[2]
local listLen = tonumber(ARGV[3])
local endMode = ARGV[4]
local curEpoch = redis.call('HGET', key, 'epoch')
if expectEpoch ~= '' and curEpoch ~= false and curEpoch ~= nil and tostring(curEpoch) ~= expectEpoch then
  return {'epoch_mismatch', tostring(curEpoch)}
end
local field = 'seq:' .. routeId
local pos = tonumber(redis.call('HGET', key, field) or '0')
local index
if pos < listLen then
  index = pos
elseif endMode == '404' then
  return {'exhausted'}
elseif endMode == 'stick-on-last' then
  index = listLen - 1
else
  index = pos % listLen
end
redis.call('HSET', key, field, pos + 1)
redis.call('HINCRBY', key, 'version', 1)
return {'ok', tostring(index), tostring(pos)}
`;

const SET_SCENARIO = `
local key = KEYS[1]
local name = ARGV[1]
local newState = ARGV[2]
local started = ARGV[3]
local cur = redis.call('HGET', key, 'sc:' .. name)
if cur == false or cur == nil or cur == '' then cur = started end
if cur ~= newState then
  redis.call('HSET', key, 'sc:' .. name, newState)
  redis.call('HINCRBY', key, 'version', 1)
end
return {'ok'}
`;

const RESET_ROUTE = `
local key = KEYS[1]
local name = ARGV[1]
if name ~= '' then
  redis.call('HDEL', key, 'sc:' .. name)
else
  local fields = redis.call('HKEYS', key)
  for _, f in ipairs(fields) do
    if string.sub(f, 1, 3) == 'sc:' or string.sub(f, 1, 4) == 'seq:' or string.sub(f, 1, 4) == 'rng:' then
      redis.call('HDEL', key, f)
    end
  end
end
redis.call('HINCRBY', key, 'version', 1)
return {'ok'}
`;

const RESET_SESSION = `
local key = KEYS[1]
local epoch = ARGV[1]
redis.call('DEL', key)
redis.call('HSET', key,
  'epoch', epoch,
  'cass_state', 'INITIAL',
  'used', '[]',
  'idem', '{}',
  'version', '1')
return {'ok', epoch}
`;

/** Atomic cassette consume: idempotency first, then unused occurrence (strict state). */
const CONSUME_REPLAY = `
local key = KEYS[1]
local expectEpoch = ARGV[1]
local epoch = redis.call('HGET', key, 'epoch')
if epoch == false or epoch == nil or epoch == '' then
  epoch = expectEpoch
  redis.call('HSET', key, 'epoch', epoch, 'cass_state', 'INITIAL', 'used', '[]', 'idem', '{}')
elseif expectEpoch ~= '' and tostring(epoch) ~= expectEpoch then
  return {'epoch_mismatch', tostring(epoch)}
end
local scope = ARGV[2]
local bodyHash = ARGV[3]
local mode = ARGV[4]
local candidatesJson = ARGV[5]
local interactionJson = ARGV[6]

if scope ~= '' then
  local ok, idem = pcall(cjson.decode, redis.call('HGET', key, 'idem') or '{}')
  if not ok then idem = {} end
  local cached = idem[scope]
  if cached ~= nil then
    if cached.bodyHash ~= bodyHash then
      return {'idempotency_conflict'}
    end
    return {'idempotent', cached.interactionJson}
  end
end

local okU, used = pcall(cjson.decode, redis.call('HGET', key, 'used') or '[]')
if not okU then used = {} end
local usedSet = {}
for _, s in ipairs(used) do usedSet[tostring(s)] = true end

local okC, candidates = pcall(cjson.decode, candidatesJson)
if not okC then return {'miss', 'body_hash'} end

local currentState = redis.call('HGET', key, 'cass_state') or 'INITIAL'
local picked = nil
for _, c in ipairs(candidates) do
  local seq = tostring(c.sequence)
  if not usedSet[seq] then
    if mode ~= 'strict' or c.state_required == currentState then
      picked = c
      break
    end
  end
end

if picked == nil then
  if #candidates == 0 then return {'miss', ARGV[7]} end
  local anyUnused = false
  for _, c in ipairs(candidates) do
    if not usedSet[tostring(c.sequence)] then anyUnused = true break end
  end
  if not anyUnused then return {'miss', 'occurrences_exhausted'} end
  if mode == 'strict' then return {'miss', 'state_required'} end
  return {'miss', 'body_hash'}
end

table.insert(used, picked.sequence)
redis.call('HSET', key, 'used', cjson.encode(used))
redis.call('HSET', key, 'cass_state', picked.state_next)
if scope ~= '' and interactionJson ~= '' then
  local okI, idem = pcall(cjson.decode, redis.call('HGET', key, 'idem') or '{}')
  if not okI then idem = {} end
  idem[scope] = { bodyHash = bodyHash, interactionJson = interactionJson }
  redis.call('HSET', key, 'idem', cjson.encode(idem))
end
redis.call('HINCRBY', key, 'version', 1)
return {'hit', tostring(picked.sequence), epoch}
`;

const RNG_CAS = `
local key = KEYS[1]
local field = ARGV[1]
local expect = ARGV[2]
local nextState = ARGV[3]
local cur = redis.call('HGET', key, field)
if cur == false or cur == nil then cur = expect end
if tostring(cur) ~= expect then return {'conflict'} end
redis.call('HSET', key, field, nextState)
redis.call('HINCRBY', key, 'version', 1)
return {'ok'}
`;

type RedisAuthorityOptions = {
  url: string;
  environmentId: string;
  prefix?: string;
  maxInFlight?: number;
  commandTimeoutMs?: number;
};

/**
 * Synchronous Redis Lua authority for sequence / scenario / cassette epoch.
 * Fail-closed: Redis errors become AuthorityUnavailableError (503).
 */
export class RedisRuntimeStateAuthority implements RuntimeStateAuthority {
  readonly kind = 'redis' as const;
  private redis: Redis;
  private key: string;
  private mirror = new CassetteSession();
  private version = 0;
  private inFlight = 0;
  private maxInFlight: number;
  private metricsState: AuthorityMetrics = {
    redisRttMs: 0,
    shedCount: 0,
    epochMismatchCount: 0,
    errorCount: 0
  };
  private scenarioCache = new Map<string, string>();
  private readyPromise: Promise<void>;
  readonly environmentId: string;

  constructor(opts: RedisAuthorityOptions) {
    this.environmentId = opts.environmentId;
    const prefix = opts.prefix ?? 'mockora:auth';
    this.key = `${prefix}:{${opts.environmentId}}:rt`;
    this.maxInFlight = opts.maxInFlight ?? DEFAULT_ADMISSION;
    this.redis = new Redis(opts.url, {
      enableOfflineQueue: false,
      commandTimeout: opts.commandTimeoutMs ?? 1_000,
      maxRetriesPerRequest: 1,
      lazyConnect: false
    });
    this.redis.on('error', (err) =>
      log.warn('redis_authority.error', { environmentId: opts.environmentId, error: err.message })
    );
    this.readyPromise = this.waitConnected()
      .then(() => this.ensureEpoch())
      .catch((err) => {
        log.warn('redis_authority.init_failed', {
          environmentId: opts.environmentId,
          error: err instanceof Error ? err.message : String(err)
        });
      });
  }

  private waitConnected() {
    if (this.redis.status === 'ready') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const t = setTimeout(() => {
        cleanup();
        reject(new Error('Redis authority connect timeout'));
      }, 5_000);
      const cleanup = () => {
        clearTimeout(t);
        this.redis.off('ready', onReady);
        this.redis.off('error', onError);
      };
      this.redis.once('ready', onReady);
      this.redis.once('error', onError);
    });
  }

  metrics() {
    return { ...this.metricsState };
  }

  cassetteSession() {
    return this.mirror;
  }

  getVersion() {
    return this.version;
  }

  async ready() {
    try {
      if (this.redis.status !== 'ready') {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(t);
            this.redis.off('ready', done);
            resolve();
          };
          const t = setTimeout(done, 3_000);
          if (this.redis.status === 'ready') return done();
          this.redis.once('ready', done);
        });
      }
      await this.readyPromise;
      const pong = await this.redis.ping();
      return String(pong).toUpperCase() === 'PONG';
    } catch {
      return false;
    }
  }

  private setEpoch(epoch: string) {
    this.mirror.epoch = epoch as typeof this.mirror.epoch;
  }

  private async ensureEpoch() {
    const existing = await this.redis.hget(this.key, 'epoch');
    if (existing) {
      this.setEpoch(existing);
      await this.refreshMirror();
      return;
    }
    const epoch = randomUUID();
    await this.redis.hset(this.key, {
      epoch,
      cass_state: 'INITIAL',
      used: '[]',
      idem: '{}',
      version: '0'
    });
    this.setEpoch(epoch);
  }

  private async refreshMirror() {
    const [epoch, state, usedRaw, idemRaw, version] = await this.redis.hmget(
      this.key,
      'epoch',
      'cass_state',
      'used',
      'idem',
      'version'
    );
    if (epoch) this.setEpoch(epoch);
    this.mirror.currentState = state || 'INITIAL';
    try {
      this.mirror.used = new Set(
        (JSON.parse(usedRaw || '[]') as number[]).filter((n) => typeof n === 'number')
      );
    } catch {
      this.mirror.used = new Set();
    }
    this.mirror.idempotency.clear();
    try {
      const idem = JSON.parse(idemRaw || '{}') as Record<
        string,
        { bodyHash: string; interactionJson?: string; interaction?: CassetteInteraction }
      >;
      for (const [k, v] of Object.entries(idem)) {
        const interaction =
          v.interaction ??
          (v.interactionJson ? (JSON.parse(v.interactionJson) as CassetteInteraction) : null);
        if (interaction && typeof v.bodyHash === 'string') {
          this.mirror.idempotency.set(k, { bodyHash: v.bodyHash, interaction });
        }
      }
    } catch {
      /* ignore */
    }
    this.version = Number(version || 0) || 0;
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.maxInFlight) {
      this.metricsState.shedCount += 1;
      throw new AuthorityUnavailableError('Runtime authority concurrency shed', 1);
    }
    this.inFlight += 1;
    const t0 = Date.now();
    try {
      const result = await fn();
      this.metricsState.redisRttMs = Date.now() - t0;
      return result;
    } catch (err) {
      if (err instanceof AuthorityEpochMismatchError) {
        this.metricsState.epochMismatchCount += 1;
        throw err;
      }
      this.metricsState.errorCount += 1;
      if (err instanceof AuthorityUnavailableError) throw err;
      throw new AuthorityUnavailableError(
        err instanceof Error ? err.message : 'Redis authority failed',
        2
      );
    } finally {
      this.inFlight -= 1;
    }
  }

  private throwEpochMismatch(current?: string): never {
    if (current) this.setEpoch(current);
    throw new AuthorityEpochMismatchError(
      current ? `Cassette session epoch mismatch (current ${current})` : 'Cassette session epoch mismatch'
    );
  }

  private async loadScenarios() {
    const all = await this.redis.hgetall(this.key);
    this.scenarioCache.clear();
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('sc:') && typeof v === 'string') this.scenarioCache.set(k.slice(3), v);
    }
    if (all.version) this.version = Number(all.version) || this.version;
    if (all.epoch) this.setEpoch(all.epoch);
  }

  private scenarioState(name: string) {
    return this.scenarioCache.get(name) ?? SCENARIO_STARTED;
  }

  async pick(req: Request, route: RouteDefinition): Promise<RoutePick> {
    return this.run(async () => {
      await this.loadScenarios();
      const plan = planPick(req, route, (n) => this.scenarioState(n));
      if (plan.kind === 'none') return { kind: 'none' };
      if (plan.kind === 'ruled') {
        await this.applyScenario(plan.response.scenario);
        return { kind: 'response', response: plan.response };
      }
      if (plan.kind === 'random') {
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const field = `rng:${route.id}`;
          const raw = await this.redis.hget(this.key, field);
          const state = raw != null ? Number(raw) >>> 0 : seedOf(plan.seed);
          const next = nextRandom(state);
          const saved = (await this.redis.eval(
            RNG_CAS,
            1,
            this.key,
            field,
            String(state),
            String(next.state)
          )) as string[];
          if (Array.isArray(saved) && saved[0] === 'ok') {
            const response = plan.list[Math.floor(next.value * plan.list.length)]!;
            await this.applyScenario(response.scenario);
            return { kind: 'response', response };
          }
        }
        throw new AuthorityUnavailableError('RNG CAS contention', 1);
      }
      const raw = (await this.redis.eval(
        ADVANCE_SEQ,
        1,
        this.key,
        this.mirror.epoch,
        route.id,
        String(plan.list.length),
        plan.sequenceEnd
      )) as string[];
      if (!raw || raw[0] === 'exhausted') return { kind: 'exhausted' };
      if (raw[0] === 'epoch_mismatch') this.throwEpochMismatch(raw[1]);
      const index = Number(raw[1]);
      const position = Number(raw[2]);
      const response = plan.list[index]!;
      await this.applyScenario(response.scenario);
      return { kind: 'response', response, position };
    });
  }

  private async applyScenario(scenario?: { name: string; newState?: string } | null) {
    if (!scenario?.newState) return;
    await this.redis.eval(
      SET_SCENARIO,
      1,
      this.key,
      scenario.name,
      scenario.newState,
      SCENARIO_STARTED
    );
    this.scenarioCache.set(scenario.name, scenario.newState);
  }

  async resetRouteState(name?: string) {
    await this.run(async () => {
      await this.redis.eval(RESET_ROUTE, 1, this.key, name ?? '');
      if (name) this.scenarioCache.delete(name);
      else this.scenarioCache.clear();
      this.version += 1;
    });
  }

  async snapshot(): Promise<RuntimeStateSnapshot> {
    return this.run(async () => {
      const all = await this.redis.hgetall(this.key);
      const scenarios: Record<string, string> = {};
      const sequences: Record<string, number> = {};
      const rng: Record<string, number> = {};
      for (const [k, v] of Object.entries(all)) {
        if (k.startsWith('sc:')) scenarios[k.slice(3)] = v;
        else if (k.startsWith('seq:')) sequences[k.slice(4)] = Number(v) || 0;
        else if (k.startsWith('rng:')) rng[k.slice(4)] = Number(v) >>> 0;
      }
      return { scenarios, sequences, rng };
    });
  }

  async restore(snapshot: RuntimeStateSnapshot) {
    await this.run(async () => {
      const pipe = this.redis.pipeline();
      for (const [k, v] of Object.entries(snapshot.scenarios ?? {})) {
        if (typeof v === 'string') pipe.hset(this.key, `sc:${k}`, v);
      }
      for (const [k, v] of Object.entries(snapshot.sequences ?? {})) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          pipe.hset(this.key, `seq:${k}`, String(Math.floor(v)));
        }
      }
      for (const [k, v] of Object.entries(snapshot.rng ?? {})) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          pipe.hset(this.key, `rng:${k}`, String(v >>> 0));
        }
      }
      pipe.hincrby(this.key, 'version', 1);
      await pipe.exec();
    });
  }

  async serialize() {
    const snap = await this.snapshot();
    const text = JSON.stringify(snap);
    return Buffer.byteLength(text) > RUNTIME_STATE_MAX_BYTES ? null : text;
  }

  async cassetteEpoch() {
    return this.run(async () => {
      const epoch = await this.redis.hget(this.key, 'epoch');
      if (epoch) this.setEpoch(epoch);
      return this.mirror.epoch;
    });
  }

  async resetCassetteSession() {
    return this.resetSession();
  }

  async resetSession() {
    return this.run(async () => {
      const epoch = randomUUID();
      await this.redis.eval(RESET_SESSION, 1, this.key, epoch);
      this.mirror.reset();
      this.setEpoch(epoch);
      this.scenarioCache.clear();
      this.version += 1;
      return epoch;
    });
  }

  async consumeReplay(input: ReplayConsumeInput): Promise<ReplayConsumeResult> {
    return this.run(async () => {
      const { doc, req, mode, idempotencyScope, idempotencyBodyHash } = input;
      const method = req.method.toUpperCase();
      const same = doc.interactions
        .filter(
          (i) =>
            i.request.method === method &&
            i.request.path === req.path &&
            i.request.body_hash === req.bodyHash
        )
        .sort((a, b) => a.sequence - b.sequence);

      let emptyMiss: FailedCheck = 'path';
      if (!same.length) {
        const byPath = doc.interactions.filter((i) => i.request.path === req.path);
        if (!byPath.length) emptyMiss = 'path';
        else if (!byPath.some((i) => i.request.method === method)) emptyMiss = 'method';
        else emptyMiss = 'body_hash';
      }

      const candidates = same.map((i) => ({
        sequence: i.sequence,
        state_required: i.state_required,
        state_next: i.state_next
      }));

      // Pass the first matching interaction JSON for idempotency cache; Lua
      // only stores it when a fresh hit also has a scope.
      const firstJson = same[0] ? JSON.stringify(same[0]) : '';

      const raw = (await this.redis.eval(
        CONSUME_REPLAY,
        1,
        this.key,
        this.mirror.epoch,
        idempotencyScope ?? '',
        idempotencyBodyHash ?? '',
        mode,
        JSON.stringify(candidates),
        firstJson,
        emptyMiss
      )) as string[];

      if (!raw?.length) throw new AuthorityUnavailableError('empty consume result');

      if (raw[0] === 'epoch_mismatch') this.throwEpochMismatch(raw[1]);
      if (raw[0] === 'idempotency_conflict') {
        return { kind: 'idempotency_conflict', key: idempotencyScope ?? '' };
      }
      if (raw[0] === 'idempotent') {
        const interaction = JSON.parse(raw[1]!) as CassetteInteraction;
        return { kind: 'hit', interaction, idempotent: true };
      }
      if (raw[0] === 'miss') {
        return { kind: 'miss', failedChecks: [(raw[1] as FailedCheck) || emptyMiss] };
      }
      if (raw[0] === 'hit') {
        const sequence = Number(raw[1]);
        let interaction = same.find((i) => i.sequence === sequence);
        if (!interaction) {
          interaction = doc.interactions.find((i) => i.sequence === sequence);
        }
        if (!interaction) return { kind: 'miss', failedChecks: ['path'] };
        // Store the *actual* interaction under the idempotency scope (firstJson
        // may have been a different occurrence when several matched).
        if (idempotencyScope && idempotencyBodyHash) {
          await this.redis.eval(
            `
            local key = KEYS[1]
            local scope = ARGV[1]
            local bodyHash = ARGV[2]
            local interactionJson = ARGV[3]
            local ok, idem = pcall(cjson.decode, redis.call('HGET', key, 'idem') or '{}')
            if not ok then idem = {} end
            idem[scope] = { bodyHash = bodyHash, interactionJson = interactionJson }
            redis.call('HSET', key, 'idem', cjson.encode(idem))
            return {'ok'}
            `,
            1,
            this.key,
            idempotencyScope,
            idempotencyBodyHash,
            JSON.stringify(interaction)
          );
        }
        await this.refreshMirror();
        return { kind: 'hit', interaction };
      }
      return { kind: 'miss', failedChecks: ['path'] };
    });
  }

  async scenarioView(routes: RouteDefinition[]) {
    return this.run(async () => {
      const all = await this.redis.hgetall(this.key);
      const scenarios: Record<string, string> = {};
      const sequences: Record<string, number> = {};
      for (const [k, v] of Object.entries(all)) {
        if (k.startsWith('sc:')) scenarios[k.slice(3)] = v;
        else if (k.startsWith('seq:')) sequences[k.slice(4)] = Number(v) || 0;
      }
      if (all.epoch) this.setEpoch(all.epoch);
      return {
        sessionEpoch: this.mirror.epoch,
        scenarios,
        routes: routes
          .filter((r) => (r.responseMode ?? 'rules') !== 'rules' || r.responses.some((x) => x.scenario))
          .map((r) => ({
            routeId: r.id,
            responseMode: r.responseMode ?? 'rules',
            position: sequences[r.id] ?? 0,
            scenarios: [
              ...new Set(r.responses.map((x) => x.scenario?.name).filter(Boolean) as string[])
            ].map((name) => ({
              name,
              state: scenarios[name] ?? SCENARIO_STARTED
            }))
          }))
      };
    });
  }

  async close() {
    this.redis.disconnect();
  }
}

/**
 * True when Redis is the atomic state authority (multipod serve).
 * Opt-in via MOCKORA_REDIS_AUTHORITY=1 so the exclusive-lease path remains
 * the default rollback behaviour.
 */
export function redisAuthorityEnabled() {
  const v = (process.env.MOCKORA_REDIS_AUTHORITY ?? '').toLowerCase();
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') {
    return Boolean(process.env.REDIS_URL);
  }
  return false;
}
