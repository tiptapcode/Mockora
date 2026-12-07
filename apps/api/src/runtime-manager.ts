import {
  MockServer,
  listenConfigKey,
  type EgressPolicy,
  type LogListener,
  type RuntimeBackend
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

interface RunningInstance {
  server: MockServer;
  environment: EnvironmentDefinition;
  startedAt: string;
  unsubscribe: () => void;
  /** A2: fencing token of the lease this instance serves under. */
  fence: number | undefined;
  /** A2: set the moment the lease is lost; the mock answers 503 from then on. */
  fenced: boolean;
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

  setCassetteStore(store: CassetteStore) {
    this.cassetteStore = store;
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
    this.instances.get(environmentId)?.server.resetCassetteSession();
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
    // A2: take the lease first (throws LeaseHeldError), then advance the
    // stored fence so a deposed owner's late appends are rejected (EN-42).
    const fence = lease?.enabled ? (await lease.acquire(environment.id)).token : undefined;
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
    const server = new MockServer(environment, {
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
        fence !== undefined && lease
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
      journalLimits: journalLimitsFromEnv()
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
      throw err;
    }
    const instance: RunningInstance = {
      server,
      environment,
      startedAt: new Date().toISOString(),
      unsubscribe,
      fence,
      fenced: false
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
      if (opts.release !== false) await this.lease?.release(environmentId);
      return false;
    }
    // SS-3: MockServer.stop() flushes pending appends before closing
    instance.unsubscribe();
    try {
      // N-5: a self-fence answers in-flight requests 503 + Retry-After
      await instance.server.stop(opts.fenced ? { fenced: true, drainMs: 1_000 } : {});
    } finally {
      this.instances.delete(environmentId);
      if (opts.release !== false) await this.lease?.release(environmentId);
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
