import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  MockServer,
  listenConfigKey,
  type EgressPolicy,
  type LogListener,
  type RuntimeBackend,
  type RuntimeStateAuthority
} from '@mockora/runtime';
import type {
  EnvironmentDefinition,
  RequestLogEntry,
  RuntimeStatus
} from '@mockora/shared';
import { createEmptyCassette } from '@mockora/shared';
import type { CassetteStore } from './cassette-store.js';
import type { EnvLeaseManager } from './gateway/env-lease.js';
import { journalLimitsFromEnv } from './journal-limits.js';
import { log } from './ops/logger.js';
import {
  redisAuthorityEnabled,
  RedisRuntimeStateAuthority
} from './state/redis-runtime-authority.js';
import { RedisSharedJournal } from './state/redis-shared-journal.js';
import { RedisSharedBucketStore } from './state/redis-shared-buckets.js';
import { RedisSharedSseGate } from './state/redis-shared-sse-gate.js';

/** True when a TCP listen on host:port would succeed right now. */
function portFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.unref();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

function ephemeralPort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.once('error', reject);
    s.listen(0, host, () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

interface RunningInstance {
  server: MockServer;
  environment: EnvironmentDefinition;
  startedAt: string;
  unsubscribe: () => void;
  /** A2: fencing token of the lease this instance serves under. */
  fence: number | undefined;
  /** A2: set the moment the lease is lost; the mock answers 503 from then on. */
  fenced: boolean;
  authority?: RuntimeStateAuthority;
  journal?: RedisSharedJournal;
  buckets?: RedisSharedBucketStore;
  sseGate?: RedisSharedSseGate;
}


/** A4 wiring: who may drive RECORD/REPLAY and where mocks may connect. */
export type RuntimeSecurity = {
  serverMode: boolean;
  egressPolicyFor: (environmentId: string) => EgressPolicy;
  verifyEnvToken: (environmentId: string, token: string) => Promise<boolean>;
  fileRoot: string | null;
  upstreamTimeoutMs?: number;
  /** H-7: per-org body-hash key for this environment. */
  hashKeyFor?: (environment: EnvironmentDefinition) => Promise<string | undefined>;
};

function csv(v: string | undefined) {
  return (v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

export class RuntimeManager {
  private security: RuntimeSecurity | null = null;
  /** §14.5: Redis in server mode, MOCKORA_DATA_DIR files on desktop. */
  private runtimeBackend: RuntimeBackend | null = null;

  setRuntimeBackend(backend: RuntimeBackend | null) {
    this.runtimeBackend = backend;
  }

  /** RB-10: an environment's backup goes with it. */
  async removeRuntimeBackup(environmentId: string) {
    await this.runtimeBackend?.remove(environmentId).catch((err: Error) =>
      log.warn('runtime_backup.remove_failed', { environmentId, error: err.message })
    );
  }

  setSecurity(security: RuntimeSecurity) {
    this.security = security;
  }

  private lease: EnvLeaseManager | null = null;

  /**
   * A2: with a shared lease manager, starting a mock first takes the
   * environment's lease (LeaseHeldError when another instance holds it), and
   * losing the lease fences the mock immediately and stops it.
   */
  setLease(lease: EnvLeaseManager, onFenced?: (environmentId: string, reason: string) => void) {
    this.lease = lease;
    lease.onLost((environmentId, reason) => {
      const instance = this.instances.get(environmentId);
      if (instance) instance.fenced = true;
      onFenced?.(environmentId, reason);
      void this.serial(environmentId, () =>
        this.stopNow(environmentId, { release: false, fenced: true })
      ).catch(
        () => undefined
      );
    });
  }

  private instances = new Map<string, RunningInstance>();
  /** start/stop/apply run one at a time per environment (no double restarts). */
  private chains = new Map<string, Promise<unknown>>();

  private serial<T>(environmentId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(environmentId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.chains.set(environmentId, tail);
    void tail.then(() => {
      if (this.chains.get(environmentId) === tail) this.chains.delete(environmentId);
    });
    return run;
  }
  private logBuffers = new Map<string, RequestLogEntry[]>();
  private logListeners = new Set<LogListener>();
  private cassetteStore: CassetteStore | null = null;
  private redisAuthorityUrl: string | null = null;
  /** When true, any healthy pod may serve; Redis is the atomic authority. */
  private sharedAuthority = false;

  setCassetteStore(store: CassetteStore) {
    this.cassetteStore = store;
  }

  /**
   * Enable Redis-backed RuntimeStateAuthority for this manager. Skips exclusive
   * env leases for serve correctness (leases remain available for rollback).
   */
  setRedisAuthority(url: string | null) {
    this.redisAuthorityUrl = url;
    this.sharedAuthority = Boolean(url) && redisAuthorityEnabled();
  }

  /** Multipod shared-authority mode (any local healthy mock can serve). */
  get usesSharedAuthority() {
    return this.sharedAuthority;
  }

  onLog(listener: LogListener) {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  getLogs(environmentId: string) {
    return this.logBuffers.get(environmentId) ?? [];
  }

  clearLogs(environmentId: string) {
    this.logBuffers.set(environmentId, []);
  }

  getRunningServer(environmentId: string) {
    return this.instances.get(environmentId)?.server ?? null;
  }

  resetCassetteSession(environmentId: string) {
    return this.instances.get(environmentId)?.server.resetCassetteSession();
  }

  authorityMetrics(environmentId: string) {
    return this.instances.get(environmentId)?.authority?.metrics?.();
  }

  status(environmentId: string, environment: EnvironmentDefinition): RuntimeStatus {
    const instance = this.instances.get(environmentId);
    const protocol = environment.tls?.enabled ? 'https' : 'http';
    const publicHost =
      process.env.MOCKORA_PUBLIC_HOST ||
      process.env.MOCKORA_MOCK_HOST ||
      '127.0.0.1';
    const gatewayHost =
      process.env.MOCKORA_GATEWAY_HOST || publicHost;
    const gatewayPort = process.env.PORT || '4000';
    const grpcPort =
      instance?.server.grpcPort ??
      (environment.protocols?.grpc?.enabled
        ? environment.protocols.grpc.port || environment.port + 1000
        : undefined);
    return {
      environmentId,
      running: Boolean(instance),
      port: environment.port,
      baseUrl: instance
        ? `${protocol}://${publicHost}:${environment.port}`
        : undefined,
      gatewayPath: `http://${gatewayHost}:${gatewayPort}/m/${environmentId}`,
      startedAt: instance?.startedAt,
      protocol,
      grpcPort,
      grpcBaseUrl:
        instance && grpcPort ? `${publicHost}:${grpcPort}` : undefined,
      bindHost: instance?.server.bindAddress ?? undefined,
      sessionEpoch: instance?.server.sessionEpoch,
      fencingToken: instance?.fence,
      ...(instance && instance.server.skippedRoutes.length ? { skippedRoutes: instance.server.skippedRoutes } : {})
    };
  }

  listStatuses(environments: EnvironmentDefinition[]) {
    return environments.map((env) => this.status(env.id, env));
  }

  start(environment: EnvironmentDefinition) {
    return this.serial(environment.id, () => this.startNow(environment));
  }

  private async startNow(environment: EnvironmentDefinition) {
    const existing = this.instances.get(environment.id);
    if (existing) {
      return this.status(environment.id, environment);
    }

    const store = this.cassetteStore;
    const lease = this.lease;
    // Shared Redis authority: any pod may start/serve; skip exclusive lease.
    // Lease path remains when MOCKORA_REDIS_AUTHORITY is off (rollback).
    const useShared = this.sharedAuthority;
    const fence = !useShared && lease?.enabled ? (await lease.acquire(environment.id)).token : undefined;
    let server: MockServer;
    try {
      if (fence !== undefined && store?.advanceFence) {
        await store.advanceFence(environment.id, fence, lease!.instanceId);
      }
      server = await this.createServer(environment, fence);
    } catch (err) {
      if (fence !== undefined) await lease!.release(environment.id);
      throw err;
    }
    return this.status(environment.id, environment);
  }

  private async createServer(environment: EnvironmentDefinition, fence: number | undefined) {
    const store = this.cassetteStore;
    const cassette = store ? await store.load(environment.id) : createEmptyCassette();
    const security = this.security;
    const hashKey = security?.hashKeyFor
      ? await security.hashKeyFor(environment)
      : process.env.MOCKORA_CASSETTE_HASH_KEY || undefined;
    const lease = this.lease;
    const holder: { instance?: RunningInstance } = {};
    let authority: RuntimeStateAuthority | undefined;
    let journal: RedisSharedJournal | undefined;
    let buckets: RedisSharedBucketStore | undefined;
    let sseGate: RedisSharedSseGate | undefined;
    if (this.sharedAuthority && this.redisAuthorityUrl) {
      authority = new RedisRuntimeStateAuthority({
        url: this.redisAuthorityUrl,
        environmentId: environment.id
      });
      journal = new RedisSharedJournal({
        url: this.redisAuthorityUrl,
        environmentId: environment.id,
        limits: journalLimitsFromEnv(),
        secretKey: hashKey,
        redaction: {
          headers: csv(process.env.MOCKORA_REDACT_HEADERS),
          queryParams: csv(process.env.MOCKORA_REDACT_QUERY_PARAMS)
        }
      });
      buckets = new RedisSharedBucketStore({
        url: this.redisAuthorityUrl,
        environmentId: environment.id
      });
      sseGate = new RedisSharedSseGate({
        url: this.redisAuthorityUrl,
        environmentId: environment.id
      });
      // Soft wait: if Redis is briefly slow at start, still attempt serve and
      // fail closed per-request rather than blocking environment start forever.
      const ready = await authority.ready?.();
      if (!ready) {
        log.warn('runtime.redis_authority_not_ready', { environmentId: environment.id });
      }
      const journalReady = await journal.ready();
      if (!journalReady) {
        log.warn('runtime.redis_journal_not_ready', { environmentId: environment.id });
      }
      const bucketsReady = await buckets.ready();
      if (!bucketsReady) {
        log.warn('runtime.redis_buckets_not_ready', { environmentId: environment.id });
      }
      const sseReady = await sseGate.ready();
      if (!sseReady) {
        log.warn('runtime.redis_sse_gate_not_ready', { environmentId: environment.id });
      }
    }
    // Shared authority on one host (local tests): preferred env.port may already
    // be taken by another pod — bind an ephemeral port and advertise it.
    let listenEnv = environment;
    if (this.sharedAuthority) {
      const host = environment.hostname || '127.0.0.1';
      if (!(await portFree(environment.port, host))) {
        const port = await ephemeralPort(host);
        listenEnv = { ...environment, port };
        log.info('runtime.port_remapped', {
          environmentId: environment.id,
          preferred: environment.port,
          port
        });
      }
    }
    const server = new MockServer(listenEnv, {
      serverMode: security?.serverMode ?? false,
      egressPolicy: security
        ? () => security.egressPolicyFor(environment.id)
        : undefined,
      verifyEnvToken: security
        ? (token) => security.verifyEnvToken(environment.id, token)
        : undefined,
      fileRoot: security?.fileRoot ?? null,
      // D-2 / X40: desktop mocks are loopback-only unless explicitly opted in
      loopbackOnly: !(security?.serverMode ?? false),
      allowLanBind: ['1', 'true', 'yes'].includes(
        (process.env.MOCKORA_DESKTOP_ALLOW_LAN ?? '').toLowerCase()
      ),
      onWarning: (code, message) =>
        log.warn(`runtime.${code}`, { environmentId: environment.id, message }),
      upstreamTimeoutMs: security?.upstreamTimeoutMs,
      cassette,
      cassetteSink: store
        ? { append: (interaction) => store.append(environment.id, interaction, fence) }
        : undefined,
      admit:
        !this.sharedAuthority && fence !== undefined && lease
          ? () => !holder.instance?.fenced && lease.isServing(environment.id)
          : undefined,
      redaction: {
        requestHeaders: csv(process.env.MOCKORA_REDACT_HEADERS),
        responseHeaders: csv(process.env.MOCKORA_REDACT_RESPONSE_HEADERS),
        queryParams: csv(process.env.MOCKORA_REDACT_QUERY_PARAMS)
      },
      hashKey,
      onCassetteWarning: (w) => log.warn(`cassette.${w.code}`, w),
      runtimeBackend: this.runtimeBackend ?? undefined,
      // CV-7: the 64 MB per-environment journal cap is configurable (same caps as the backup, RB-4)
      journalLimits: journalLimitsFromEnv(),
      stateAuthority: authority,
      sharedJournal: journal,
      sharedBucketStore: buckets,
      sharedSseGate: sseGate
    });
    if (!this.logBuffers.has(environment.id)) {
      this.logBuffers.set(environment.id, []);
    }

    const unsubscribe = server.onLog((entry) => {
      const buffer = this.logBuffers.get(environment.id) ?? [];
      buffer.unshift(entry);
      if (buffer.length > 500) buffer.length = 500;
      this.logBuffers.set(environment.id, buffer);
      for (const listener of this.logListeners) listener(entry);
    });

    try {
      await server.start();
    } catch (err) {
      unsubscribe();
      if (authority && 'close' in authority) {
        await (authority as RedisRuntimeStateAuthority).close();
      }
      await journal?.close().catch(() => undefined);
      await buckets?.close().catch(() => undefined);
      await sseGate?.close().catch(() => undefined);
      throw err;
    }
    const instance: RunningInstance = {
      server,
      environment: listenEnv,
      startedAt: new Date().toISOString(),
      unsubscribe,
      fence,
      fenced: false,
      authority,
      journal,
      buckets,
      sseGate
    };
    holder.instance = instance;
    this.instances.set(environment.id, instance);
    return server;
  }

  stop(environmentId: string) {
    return this.serial(environmentId, () => this.stopNow(environmentId));
  }

  private async stopNow(environmentId: string, opts: { release?: boolean; fenced?: boolean } = {}) {
    const instance = this.instances.get(environmentId);
    if (!instance) {
      if (!this.sharedAuthority && opts.release !== false) await this.lease?.release(environmentId);
      return false;
    }
    // SS-3: MockServer.stop() flushes pending appends before closing
    instance.unsubscribe();
    try {
      // N-5: a self-fence answers in-flight requests 503 + Retry-After
      await instance.server.stop(opts.fenced ? { fenced: true, drainMs: 1_000 } : {});
    } finally {
      this.instances.delete(environmentId);
      if (instance.authority && 'close' in instance.authority) {
        await (instance.authority as RedisRuntimeStateAuthority).close().catch(() => undefined);
      }
      await instance.journal?.close().catch(() => undefined);
      await instance.buckets?.close().catch(() => undefined);
      await instance.sseGate?.close().catch(() => undefined);
      if (!this.sharedAuthority && opts.release !== false) await this.lease?.release(environmentId);
    }
    return true;
  }

  /** Graceful shutdown: flush and stop every local mock, giving leases up. */
  async stopAll() {
    await Promise.all([...this.instances.keys()].map((id) => this.stop(id)));
  }

  /** A2: does this instance currently serve the environment? */
  isLocalOwner(environmentId: string) {
    const instance = this.instances.get(environmentId);
    if (!instance || instance.fenced) return false;
    // Shared Redis authority: any healthy local mock may serve.
    if (this.sharedAuthority) return true;
    return instance.fence === undefined || (this.lease?.isServing(environmentId) ?? true);
  }

  localIds() {
    return [...this.instances.keys()];
  }

  /**
   * A5: hot-swap a running environment's routes/settings, keeping the replay
   * session, idempotency cache and pending appends. Falls back to a restart
   * only when the listen config (port, host, TLS, gRPC) changed. D-4: a
   * restart is a new listener, so it starts a new replay session (epoch);
   * the result says so, and callers surface it. Serialized per environment
   * and idempotent: applying the same definition twice never restarts twice.
   */
  apply(environment: EnvironmentDefinition): Promise<RuntimeApplyResult> {
    return this.serial(environment.id, async () => {
      const instance = this.instances.get(environment.id);
      if (!instance) {
        return {
          running: false,
          restarted: false,
          sessionReset: false,
          previousEpoch: null,
          sessionEpoch: null,
          status: this.status(environment.id, environment)
        };
      }
      const previousEpoch = instance.server.sessionEpoch;
      const listenChanged =
        listenConfigKey(instance.environment) !== listenConfigKey(environment);
      const result = await instance.server.apply(environment);
      if (result.restartRequired) {
        // keep the lease across the restart so no other instance slips in
        await this.stopNow(environment.id, { release: false });
        const status = await this.startNow(environment);
        return {
          running: true,
          restarted: true,
          sessionReset: true,
          reason: 'listen_config_changed' as const,
          previousEpoch,
          sessionEpoch: this.instances.get(environment.id)?.server.sessionEpoch ?? null,
          status
        };
      }
      instance.environment = environment;
      return {
        running: true,
        restarted: false,
        sessionReset: result.sessionReset,
        reason: result.sessionReset
          ? ('traffic_mode_changed' as const)
          : listenChanged
            ? ('listen_config_changed' as const)
            : undefined,
        previousEpoch,
        sessionEpoch: instance.server.sessionEpoch,
        status: this.status(environment.id, environment)
      };
    });
  }

  restart(environment: EnvironmentDefinition) {
    return this.serial(environment.id, async () => {
      await this.stopNow(environment.id, { release: false });
      return this.startNow(environment);
    });
  }
}

/** D-4: what applying a saved definition did to a running mock. */
export type RuntimeApplyResult = {
  running: boolean;
  restarted: boolean;
  sessionReset: boolean;
  reason?: 'listen_config_changed' | 'traffic_mode_changed';
  previousEpoch: string | null;
  sessionEpoch: string | null;
  status: RuntimeStatus;
};
