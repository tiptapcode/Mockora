import express from 'express';
import { Redis } from 'ioredis';
import {
  createDefaultRoute,
  DEFAULT_FORWARD_MUTATE_TEMPLATE,
  DEFAULT_SCRIPT_TEMPLATE,
  type CallbackDefinition,
  type DataBucket,
  type EnvironmentDefinition,
  type RouteDefinition,
  type RouteResponse,
  type StudioEvent,
  CASSETTE_LIMITS,
  JOURNAL_MATCHED_BY,
  createEmptyCassette,
  interactionBytes,
  validateCassetteDocument,
  type JournalMatchedBy,
  type VerifyRequest,
  API_TOKEN_DEFAULT_DAYS,
  API_TOKEN_MAX_DAYS,
  findHeaderProblem,
  isApiTokenScope,
  MOCKORA_API_VERSION,
  scopesAllowedForRole,
  type AuthRole,
  type ShareRole
} from '@mockora/shared';
import {
  mentionsRedacted,
  redactCassette,
  MAX_ROWS,
  redactJournalEntry,
  redactLogEntry,
  redactVerifyResult
} from '@mockora/shared';
import type { Response } from 'express';
import path from 'node:path';
import {
  checkRoutePath,
  EgressDeniedError,
  findRoutePathProblem,
  exportOpenApi,
  FileRuntimeBackend,
  resolveEgressTarget,
  importOpenApiAsync,
  mergeImportedRoutes,
  OpenApiImportError,
  type ImportMergeResult,
  type OpenApiImportResult,
  AuthorityUnavailableError,
  JournalEpochChangedError,
  listenConfigKey,
  routeFromLog,
  VerifyInputError
} from '@mockora/runtime';
import { RedisRuntimeBackend } from './runtime-backup-redis.js';
import { createApiRateLimiter } from './rate-limits.js';
import { paginate, parsePageQuery } from './list-page.js';
import { checkEnvironment, checkRoute } from './validation.js';
import { HttpError, validationError } from './http-errors.js';
import {
  authRequiredSetting,
  settingBool,
  settingInt,
  settingList,
  settingsSummary,
  settingStr,
  validateSettings
} from './config.js';
import { ApiKeyStore, extractBearer, roleAtLeast } from './auth/api-keys.js';
import { AuditLog } from './auth/audit.js';
import { createEmailProvider, type EmailProvider } from './email/mailer.js';
import { mountSharingRoutes } from './sharing/routes.js';
import { SharingStore } from './sharing/store.js';
import { ensureDesktopToken } from './auth/desktop-token.js';
import {
  createAuthMiddleware,
  identify,
  principalOf,
  rolesEnforced,
  type AuthedRequest
} from './auth/middleware.js';
import {
  envCreateScopes,
  envUpdateScopes,
  shareEnvUpdate,
  shareRouteWrite,
  isRedactedLiteral,
  secretValueMatchers,
  TokenWriteLimiter,
  verifyScopes
} from './auth/token-guard.js';
import {
  apiNotFound,
  authenticateBeforeBody,
  canonicalizeApiPaths,
  createPolicyGuard,
  installRoutePolicies,
  policy,
  writeManifest
} from './auth/route-policy.js';
import {
  beginOidcLogin,
  finishOidcLogin,
  oidcEnabled,
  oidcStatus
} from './auth/oidc.js';
import {
  buildShareScope,
  shareAllowsEnvironment,
  filterEnvironments,
  filterOrganizations,
  filterWorkspaces,
  forbidScoped,
  hiddenFromShareOnly,
  keyAllowsEnvironment,
  keyAllowsWorkspace
} from './auth/scope.js';
import type { ScopeLookup, ShareScope } from './auth/scope.js';
import { studioBus } from './events/studio-bus.js';
import {
  attachGatewayUpgrade,
  mountGatewayAdminRoutes,
  mountMockGateway
} from './gateway/mock-gateway.js';
import { normalizeAllowList } from './auth/env-tokens.js';
import { isDesktopMode } from './db/pool.js';
import { RuntimeRegistry } from './gateway/runtime-registry.js';
import { EnvLeaseManager, LeaseHeldError } from './gateway/env-lease.js';
import { resolveOwner } from './gateway/mock-gateway.js';
import { redisAuthorityEnabled } from './state/redis-runtime-authority.js';
import { OrgHashKeys, newMasterSecret } from './cassette-hash-key.js';
import {
  applyHttpMiddleware,
  asyncHandler,
  configureServerTimeouts,
  errorHandler
} from './middleware.js';
import { param } from './http-params.js';
import { journalLimitsFromEnv } from './journal-limits.js';
import { log } from './ops/logger.js';
import { inc, renderPrometheus } from './ops/metrics.js';
import { RuntimeManager } from './runtime-manager.js';
import {
  EnvironmentStore,
  OrderVersionConflictError,
  VersionConflictError,
  type EnvPatch
} from './store.js';

/** A route (or other sub-resource) addressed by a versioned write is gone. */
class PatchNotFoundError extends Error {}

/** A6: ETag for an environment version. */
function envEtag(env: { version: number }) {
  return `"${env.version}"`;
}

/**
 * A6: parse If-Match ("3", W/"3" or 3). undefined = missing, null =
 * unparseable, '*' = any current version (RFC 9110 §13.1.1: `*` matches
 * whenever the resource exists). A list of several tags is rejected (400).
 */
function parseIfMatch(header: string | undefined): number | '*' | undefined | null {
  if (header === undefined || header.trim() === '') return undefined;
  if (header.trim() === '*') return '*';
  const m = /^\s*(?:W\/)?"?(\d+)"?\s*$/.exec(header);
  return m ? Number(m[1]) : null;
}

/** The version to enforce: '*' (any existing) enforces nothing beyond existence. */
function expectedFrom(parsed: number | '*'): number | undefined {
  return parsed === '*' ? undefined : parsed;
}

const PORT = settingInt('PORT') ?? 4000;
const store = new EnvironmentStore();
const runtime = new RuntimeManager();
const keys = new ApiKeyStore();
const audit = new AuditLog();
const sharing = new SharingStore();
let mailer: EmailProvider | null = null;
// D10: one shared window per token across instances in server mode
const tokenWrites = new TokenWriteLimiter(
  undefined,
  undefined,
  settingStr('REDIS_URL') && !isDesktopMode()
    ? new Redis(settingStr('REDIS_URL')!, { maxRetriesPerRequest: 1, enableOfflineQueue: false }).on('error', (err) =>
        log.warn('ratelimit.redis_error', { error: err.message })
      )
    : null
);
// SH-1: invitation creates / resends per person, shared across instances
const inviteLimiter = new TokenWriteLimiter(
  settingInt('MOCKORA_INVITE_RATE_LIMIT') ?? 30,
  settingInt('MOCKORA_INVITE_RATE_WINDOW_MS') ?? 3_600_000,
  settingStr('REDIS_URL') && !isDesktopMode()
    ? new Redis(settingStr('REDIS_URL')!, { maxRetriesPerRequest: 1, enableOfflineQueue: false }).on('error', (err) =>
        log.warn('ratelimit.redis_error', { error: err.message })
      )
    : null
);
const registry = new RuntimeRegistry();
/** A2 / E4: lease TTL 10 s, renew 3 s, self-fence at TTL - 2 s (overridable for ops). */
const lease = new EnvLeaseManager({
  ttlMs: settingInt('MOCKORA_LEASE_TTL_MS'),
  renewMs: settingInt('MOCKORA_LEASE_RENEW_MS'),
  fenceMarginMs: settingInt('MOCKORA_LEASE_FENCE_MARGIN_MS')
});
const hashKeys = new OrgHashKeys(async () => {
  const configured = settingStr('MOCKORA_CASSETTE_HASH_KEY');
  if (configured) return configured;
  return store.cassetteHashMaster(newMasterSecret);
});

async function main() {
  // CFG-1: one validated settings table; the summary never prints a secret
  for (const problem of validateSettings()) log.warn('config.warning', { problem });
  log.info('config.summary', { settings: settingsSummary() });
  await store.init();
  // S-5: file-mode audit rows live next to environments.json
  const fileDataDir = path.resolve(settingStr('MOCKORA_DATA_DIR') || path.resolve(process.cwd(), 'data'));
  // H1: file mode keeps principal roles and disables across restarts
  await keys.init({ dataDir: fileDataDir });
  await audit.init(fileDataDir);
  await sharing.init(fileDataDir);
  // M6 / §8: the desktop local MCP token (0600) in the data dir
  if (isDesktopMode()) {
    await ensureDesktopToken(keys, { dataDir: fileDataDir, port: PORT });
  }
  await registry.start();
  // A2: leases only matter when several instances share Redis (server mode)
  // Multipod Redis authority skips exclusive leases for serve correctness.
  const useRedisAuthority =
    !isDesktopMode() && Boolean(settingStr('REDIS_URL')) && redisAuthorityEnabled();
  if (!isDesktopMode() && settingStr('REDIS_URL')) {
    lease.connect(settingStr('REDIS_URL')!);
    await lease.ready();
  }
  registry.instanceId = lease.instanceId;
  if (useRedisAuthority) {
    registry.multiMember = true;
    runtime.setRedisAuthority(settingStr('REDIS_URL')!);
    log.info('runtime.redis_authority', { enabled: true });
  } else {
    runtime.setLease(lease, (environmentId, reason) => {
      registry.forgetLocal(environmentId);
      log.warn('runtime.fenced', { environmentId, reason });
    });
  }
  runtime.setSecurity({
    // H-7: per-org HMAC key for cassette body hashes
    hashKeyFor: (env) => hashKeys.forOrg(store.organizationOf(env) ?? 'unscoped'),
    serverMode: !isDesktopMode(),
    egressPolicyFor: (id) => store.egressPolicyFor(id),
    verifyEnvToken: (id, token) => store.verifyEnvToken(id, token),
    fileRoot: settingStr('MOCKORA_FILE_ROOT') || null,
    upstreamTimeoutMs: settingInt('MOCKORA_UPSTREAM_TIMEOUT_MS')
  });
  runtime.setCassetteStore(store.cassettes);
  // §14.5 RB-1 / RB-2: runtime-state backup (Redis in server mode, files on desktop)
  if (!isDesktopMode() && settingStr('REDIS_URL')) {
    const backend = new RedisRuntimeBackend(settingStr('REDIS_URL')!);
    await backend.ready();
    runtime.setRuntimeBackend(backend);
  } else if (!settingStr('DATABASE_URL') || settingStr('MOCKORA_DATA_DIR')) {
    // file store / desktop: next to environments.json in MOCKORA_DATA_DIR
    const dir = path.resolve(settingStr('MOCKORA_DATA_DIR') || path.resolve(process.cwd(), 'data'));
    runtime.setRuntimeBackend(
      new FileRuntimeBackend(dir, journalLimitsFromEnv())
    );
  }

  store.setReloader({
    onEnvironmentChanged: async (env, deletedId) => {
      if (deletedId) {
        await runtime.stop(deletedId);
        await registry.unregister(deletedId);
        studioBus.publish({
          type: 'environment.deleted',
          environmentId: deletedId
        });
        return;
      }
      if (!env) return;
      // D-1: saves can finish out of order; always apply the newest cached copy
      env = store.get(env.id) ?? env;
      studioBus.publish({
        type: 'environment.changed',
        environmentId: env.id,
        workspaceId: env.workspaceId
      });
      const status = runtime.status(env.id, env);
      if (status.running) {
        // A5: hot-swap; restart only when the listen config changed
        const applied = await runtime.apply(env);
        if (applied.restarted) {
          await registry.register(env.id, applied.status.port, applied.status.fencingToken);
        }
      }
    }
  });

  // ---- A2: ownership control, takeover and graceful shutdown ----
  registry.onControl((msg) => {
    if (msg.type !== 'stop' || msg.from === registry.podId) return;
    void runtime
      .stop(msg.environmentId)
      .catch(() => false)
      .then(async (stopped) => {
        // Drop this pod's membership too, in case a warm-start registered
        // again after the stopper cleared the member set.
        await registry.leave(msg.environmentId).catch(() => undefined);
        const env = store.get(msg.environmentId);
        if (stopped && env) {
          studioBus.publish({ type: 'runtime.status', statuses: [runtime.status(env.id, env)] });
        }
      })
      .catch(() => undefined);
  });

  /**
   * E4 takeover: an environment that should be running (desired set) but has
   * no live lease is started here. Lease NX makes exactly one instance win;
   * the winner starts at INITIAL with a new session epoch (X41).
   * With Redis authority, every healthy pod starts desired envs (shared serve).
   */
  let takeoverBusy = false;
  async function takeoverTick() {
    if (takeoverBusy) return;
    if (!useRedisAuthority && !lease.enabled) return;
    takeoverBusy = true;
    try {
      for (const id of await registry.desired()) {
        const env = store.get(id);
        if (!env || runtime.getRunningServer(id)) continue;
        if (!useRedisAuthority && (await lease.holder(id))) continue;
        try {
          const status = await runtime.start(env);
          await registry.register(id, status.port, status.fencingToken);
          log.info(useRedisAuthority ? 'runtime.warm_start' : 'lease.takeover', {
            environmentId: id,
            token: status.fencingToken,
            sessionEpoch: status.sessionEpoch
          });
          studioBus.publish({ type: 'runtime.status', statuses: [status] });
        } catch (err) {
          if (!(err instanceof LeaseHeldError)) {
            log.warn('lease.takeover_failed', {
              environmentId: id,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      }
    } catch (err) {
      log.warn('lease.takeover_tick_failed', {
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      takeoverBusy = false;
    }
  }
  if (lease.enabled || useRedisAuthority) {
    const every = settingInt('MOCKORA_TAKEOVER_INTERVAL_MS') ?? 1000;
    setInterval(() => void takeoverTick(), every + Math.floor(Math.random() * 250)).unref();
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('api.shutdown', { signal });
    // Flush appends and give leases up; the desired set stays, so another
    // instance takes over right away instead of waiting for the TTL.
    const force = setTimeout(() => process.exit(0), 5000);
    force.unref();
    void runtime
      .stopAll()
      .catch(() => undefined)
      .then(() => lease.close())
      .then(() => registry.close())
      .finally(() => process.exit(0));
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  // Stream mock request logs to Studio over SSE (avoids slow REST poll)
  runtime.onLog((entry) => {
    studioBus.publish({ type: 'log.entry', entry });
  });

  /**
   * API-1: every /api/environments/:id/* handler loads the environment through
   * here: 404 when missing, 403 when the caller's key is scoped elsewhere.
   */
  function scopedEnv(req: AuthedRequest, res: Response): EnvironmentDefinition | null {
    const env = store.get(param(req.params.id, 'id'));
    if (!env) {
      res.status(404).json({ error: 'Environment not found' });
      return null;
    }
    if (forbidScoped(req, res, keyAllowsEnvironment(req, env, store.listWorkspaces()))) {
      return null;
    }
    return env;
  }

  /**
   * A6 / D-1: versioned write of one environment. The If-Match header is
   * required (428 when missing, 400 when unparseable, 412 on mismatch) unless
   * `optional` is set, in which case it is checked only when sent. The patch
   * is computed from the row under its lock, so a write never resurrects a
   * stale copy of another part of the definition.
   */
  async function versionedWrite(
    req: AuthedRequest,
    res: Response,
    env: EnvironmentDefinition,
    patch: EnvPatch,
    opts: { optional?: boolean } = {}
  ): Promise<EnvironmentDefinition | null> {
    const expected = parseIfMatch(req.header('if-match'));
    if (expected === undefined && !opts.optional) {
      res.setHeader('ETag', envEtag(env));
      res.status(428).json({
        error: 'If-Match header required (send the ETag from GET /api/environments/:id)',
        version: env.version
      });
      return null;
    }
    if (expected === null) {
      res.status(400).json({ error: 'If-Match must be one environment version ETag (e.g. "3") or *' });
      return null;
    }
    let next: EnvironmentDefinition | null;
    try {
      next = await store.update(
        env.id,
        patch,
        expected === undefined ? undefined : expectedFrom(expected)
      );
    } catch (err) {
      if (err instanceof VersionConflictError) {
        res.setHeader('ETag', envEtag(err.current));
        res.status(412).json({
          error: 'Environment was changed by someone else; reload and retry',
          version: err.current.version,
          environment: err.current
        });
        return null;
      }
      if (err instanceof PatchNotFoundError) {
        res.status(404).json({ error: err.message });
        return null;
      }
      throw err;
    }
    if (!next) {
      res.status(404).json({ error: 'Environment not found' });
      return null;
    }
    // decision 7: deleted folders take their shares and open invitations with them
    const kept = new Set((next.folders ?? []).map((f) => f.id));
    const gone = (env.folders ?? []).map((f) => f.id).filter((id) => !kept.has(id));
    if (gone.length) await cleanupShares(req, env.id, gone);
    res.setHeader('ETag', envEtag(next));
    return next;
  }

  /** Decision 7: drop memberships and revoke open invitations of deleted resources (audited). */
  async function cleanupShares(req: AuthedRequest, environmentId: string, folderIds: string[] | 'all') {
    try {
      const out = await sharing.removeResources(environmentId, folderIds);
      if (!out.members && !out.invitations) return;
      log.info('sharing.cleanup', { environmentId, folders: folderIds === 'all' ? 'all' : folderIds.length, ...out });
      void audit.record({
        tokenId: req.apiKey?.scopes ? req.apiKey.id : null,
        tokenName: req.apiKey?.scopes ? req.apiKey.name : null,
        actor: principalOf(req),
        tool: 'sharing.cleanup',
        method: req.method,
        path: req.path,
        environmentId,
        status: 200,
        result: 'ok'
      });
    } catch (err) {
      log.warn('sharing.cleanup_failed', { environmentId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * M4: every enabled header row in an environment / route / response body
   * must be sendable. Answers 400 invalid_header (with where it is) or false.
   */
  function rejectBadHeaders(res: Response, body: unknown): boolean {
    if (!body || typeof body !== 'object') return false;
    const b = body as Record<string, unknown>;
    const fail = (where: Record<string, unknown>, p: { index: number; key: string; message: string }) => {
      res.status(400).json({ error: p.message, reason: 'invalid_header', ...where, index: p.index, key: p.key });
      return true;
    };
    const env = findHeaderProblem(b.headers);
    if (env) return fail({ scope: 'environment' }, env);
    const checkResponses = (responses: unknown, routeId: unknown) => {
      if (!Array.isArray(responses)) return false;
      for (const r of responses) {
        const problem = r && typeof r === 'object' ? findHeaderProblem((r as RouteResponse).headers) : null;
        if (problem) return fail({ scope: 'response', routeId: routeId ?? null, responseId: (r as RouteResponse).id ?? null }, problem);
      }
      return false;
    };
    if (checkResponses(b.responses, b.id)) return true;
    if (Array.isArray(b.routes)) {
      for (const route of b.routes) {
        if (route && typeof route === 'object' && checkResponses((route as RouteDefinition).responses, (route as RouteDefinition).id)) return true;
      }
    }
    return false;
  }

  /**
   * RP-1: a route path the mock router cannot take is refused when saved
   * (400 invalid_route_path naming the route). For a whole-environment save
   * only new or changed paths are checked, so a legacy route never blocks
   * unrelated edits (it is skipped and reported at start instead).
   */
  function rejectBadRoutePaths(res: Response, body: unknown, current?: EnvironmentDefinition | null, single?: { routeId?: string }): boolean {
    if (!body || typeof body !== 'object') return false;
    const b = body as Record<string, unknown>;
    const fail = (p: { routeId: string | null; method: string; path: string; message: string }) => {
      res.status(400).json({
        error: `Route ${p.method ? `${p.method} ` : ''}${p.path || '(no path)'}: ${p.message}`,
        reason: 'invalid_route_path',
        field: 'path',
        routeId: p.routeId,
        method: p.method,
        path: p.path
      });
      return true;
    };
    if (single) {
      if (b.path === undefined && single.routeId) return false;
      const message = checkRoutePath(b.path);
      return message ? fail({ routeId: single.routeId ?? null, method: typeof b.method === 'string' ? b.method : '', path: typeof b.path === 'string' ? b.path : '', message }) : false;
    }
    if (!Array.isArray(b.routes)) return false;
    const before = new Map((current?.routes ?? []).map((r) => [r.id, r.path]));
    const changed = (b.routes as unknown[]).filter((r) => {
      if (!r || typeof r !== 'object') return false;
      const route = r as { id?: unknown; path?: unknown };
      return typeof route.id !== 'string' || before.get(route.id) !== route.path;
    });
    const problem = findRoutePathProblem(changed);
    return problem ? fail(problem) : false;
  }

  /** API-2: validate traffic settings on environment updates. */
  function validateTrafficPatch(body: unknown): string | null {
    if (!body || typeof body !== 'object') return null;
    const b = body as Record<string, unknown>;
    if (b.trafficMode !== undefined && !['mock', 'record', 'replay'].includes(String(b.trafficMode))) {
      return 'trafficMode must be mock, record or replay';
    }
    if (
      b.cassetteMatchMode !== undefined &&
      !['occurrence', 'strict'].includes(String(b.cassetteMatchMode))
    ) {
      return 'cassetteMatchMode must be occurrence or strict';
    }
    if (b.cassetteTargetBaseUrl !== undefined) {
      if (typeof b.cassetteTargetBaseUrl !== 'string') return 'cassetteTargetBaseUrl must be a string';
      const v = b.cassetteTargetBaseUrl.trim();
      if (v) {
        try {
          const u = new URL(v);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return 'cassetteTargetBaseUrl must use http or https';
          }
        } catch {
          return 'cassetteTargetBaseUrl must be a valid URL';
        }
      }
    }
    return null;
  }

  function authEnforced() {
    return (
      keys.authRequired() ||
      oidcEnabled() ||
      authRequiredSetting()
    );
  }

  /** API-1 for SSE: drop events about environments outside the caller's scope. */
  /**
   * D4: raw traffic (logs, cassette, journal, verify, SSE log events) is
   * redacted for token/API-key callers and non-admin sessions. Only an admin
   * session, or the local user when auth is off, sees it unredacted.
   */
  function redactsTraffic(req: AuthedRequest) {
    if (req.session) return req.session.role !== 'admin';
    return Boolean(req.apiKey);
  }

  function scopeEventFilter(req: AuthedRequest, scope: () => ShareScope | null) {
    const redact = redactsTraffic(req);
    const allowedEnv = (id: string | undefined) => {
      if (!id) return true;
      const share = scope();
      const env = store.get(id);
      // a deleted environment: only a share that named it directly may hear about it
      if (!env) return share ? share.envIds.has(id) : !req.apiKey?.workspaceId && !req.apiKey?.organizationId;
      if (share && !shareAllowsEnvironment(share, env)) return false;
      return keyAllowsEnvironment(req, env, store.listWorkspaces());
    };
    return (event: StudioEvent): StudioEvent | null => {
      switch (event.type) {
        case 'log.entry':
          if (!allowedEnv(event.entry.environmentId)) return null;
          return redact ? { ...event, entry: redactLogEntry(event.entry) } : event;
        case 'environment.changed':
        case 'environment.deleted':
        case 'log.cleared':
          return allowedEnv(event.environmentId) ? event : null;
        case 'runtime.status': {
          const statuses = event.statuses.filter((st) => allowedEnv(st.environmentId));
          return statuses.length ? { ...event, statuses } : null;
        }
        default:
          return event;
      }
    };
  }

  const app = express();
  // N1 / N2: every /api route carries a policy, evaluated for the route
  // Express matched. Paths are canonicalised once, before routing and every
  // guard (case-insensitive, decoded once, slashes / dots / ;params folded).
  // SH-3: a share on this environment (or its folder / workspace) can raise a session's role
  const shareRoleFor = async (req: AuthedRequest, environmentId: string): Promise<ShareRole | null> => {
    if (!req.session || !sharingEnabled()) return null;
    const principal = principalOf(req);
    const state = await keys.principalState(principal, true);
    // fail closed: no recorded state means no share raise
    if (!state || state.adminSet || state.disabled) return null;
    const env = store.get(environmentId);
    if (!env) return null;
    return sharing.roleOnEnvironment(principal, env.id, env.workspaceId ?? null);
  };

  const scopeLookup: ScopeLookup = { getEnv: (id) => store.get(id), workspaces: () => store.listWorkspaces() };
  const routes = installRoutePolicies(
    app,
    createPolicyGuard({
      authRequired: authEnforced,
      rolesEnforced,
      getEnv: (id) => store.get(id) ?? null,
      audit,
      limiter: tokenWrites,
      memberRole: shareRoleFor,
      shareScope: (req) => shareScopeOf(req),
      lookup: scopeLookup
    })
  );
  app.use(canonicalizeApiPaths(routes));
  applyHttpMiddleware(app);


  // GW-1: the /m gateway pipes the raw request stream, so it must be mounted
  // before any body parser consumes it.
  mountMockGateway(app, { store, runtime, registry, lease });

  // Request log (structured, skip hot mock gateway)
  app.use((req, res, next) => {
    if (req.path.startsWith('/m/')) return next();
    const start = Date.now();
    res.on('finish', () => {
      if (req.path.startsWith('/api/health') || req.path === '/api/metrics') return;
      inc('http_requests_total');
      log.info('http', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Date.now() - start
      });
    });
    next();
  });

  // Identifies the caller only; each route's policy decides (route-policy.ts).
  // R3-4: runs before the body parsers, and a missing or bad credential is a
  // JSON 401 before any body byte is read.
  app.use(createAuthMiddleware(keys));
  // Issue 1: after the caller is known, so the Studio has its own bucket
  app.use(createApiRateLimiter(authEnforced));
  app.use(authenticateBeforeBody(routes, authEnforced));

  // P-7: cassette upload has its own (SEC-4 sized) parser; skip the 5mb one
  const globalJson = express.json({ limit: '5mb' });
  const isCassetteUpload = (req: express.Request) =>
    req.method === 'PUT' && /^\/api\/environments\/[^/]+\/cassette\/?$/.test(req.path);
  app.use((req, res, next) => (isCassetteUpload(req) ? next() : globalJson(req, res, next)));
  app.use(
    express.text({
      type: ['text/*', 'application/yaml', 'application/x-yaml'],
      limit: '5mb'
    })
  );
  const cassetteJson = express.json({
    limit: CASSETTE_LIMITS.maxCassetteBytes + 4 * 1024 * 1024
  });

  mountGatewayAdminRoutes(app, { store, runtime, registry, lease }, async (req, envs) => {
    await shareScopeOf(req as AuthedRequest);
    return filterEnvironments(req as AuthedRequest, envs, store.listWorkspaces());
  });

  // N-2: liveness never depends on Redis (a partition must not restart-loop
  // pods); readiness (/api/health) answers 503 + status "degraded" while the
  // lease connection is down, so load balancers stop routing to this pod.
  app.get('/api/health/live', policy({ public: 'ignore-credentials' }), (_req, res) => {
    res.json({ ok: true, service: 'mockora-api' });
  });

  app.get('/api/health', policy({ public: 'ignore-credentials' }), (_req, res) => {
    const degraded: string[] = [];
    if (lease.enabled && !lease.redisReady()) degraded.push('redis');
    if (degraded.length) {
      res.setHeader('Retry-After', '2');
      res.status(503);
    }
    res.json({
      ok: degraded.length === 0,
      status: degraded.length ? 'degraded' : 'ok',
      degraded,
      service: 'mockora-api',
      // MCP §3: the client checks the major version (runtime: desktop|server below)
      apiVersion: MOCKORA_API_VERSION,
      plane: {
        control: store.getMode(),
        data: 'memory-cache',
        sync: store.stats().redis ? 'redis-pubsub' : 'local',
        gateway: '/m/:environmentId'
      },
      authRequired: keys.authRequired() || oidcEnabled(),
      oidc: oidcEnabled(),
      sseClients: studioBus.size,
      ...store.stats()
    });
  });

  app.get('/api/metrics', policy({ public: 'ignore-credentials' }), (_req, res) => {
    const stats = store.stats();
    let authorityRtt = 0;
    let authorityShed = 0;
    let authorityEpochMismatch = 0;
    let authorityErrors = 0;
    for (const id of runtime.localIds()) {
      const m = runtime.authorityMetrics(id);
      if (!m) continue;
      authorityRtt = Math.max(authorityRtt, m.redisRttMs);
      authorityShed += m.shedCount;
      authorityEpochMismatch += m.epochMismatchCount;
      authorityErrors += m.errorCount;
    }
    res.type('text/plain').send(
      renderPrometheus({
        cache_size: stats.cacheSize,
        sse_clients: studioBus.size,
        redis: stats.redis ? 1 : 0,
        postgres: stats.postgres ? 1 : 0,
        redis_authority: useRedisAuthority ? 1 : 0,
        redis_authority_rtt_ms: authorityRtt,
        redis_authority_shed_count: authorityShed,
        redis_authority_epoch_mismatch: authorityEpochMismatch,
        redis_authority_error_count: authorityErrors
      })
    );
  });

  app.get('/api/meta/templates', policy({ public: 'ignore-credentials' }), (_req, res) => {
    res.json({
      script: DEFAULT_SCRIPT_TEMPLATE,
      forwardMutate: DEFAULT_FORWARD_MUTATE_TEMPLATE
    });
  });

  // ---- Auth: API keys ----
  app.get('/api/auth/status', policy({ public: true }), (req: AuthedRequest, res) => {
    res.json({
      authRequired: keys.authRequired() || oidcEnabled(),
      roles: ['admin', 'editor', 'viewer'],
      role: req.role ?? null,
      // UI P0-2: what the caller can actually do. Anonymous callers are admin
      // only when nothing enforces auth; otherwise null (no admin UI).
      effectiveRole: req.role ?? (authEnforced() || rolesEnforced() ? null : 'admin'),
      oidc: oidcStatus(),
      // D2: personal API tokens exist only where auth is enforced (server mode)
      tokensEnabled: tokensEnabled(),
      // SH-1: sharing and invitations (same rule)
      sharingEnabled: sharingEnabled(),
      // so the Studio can explain why invitations are off: desktop vs web without sign-in
      desktopMode: isDesktopMode(),
      // Settings → Profile: who is signed in (never the session itself)
      user: req.session
        ? { sub: req.session.sub, email: req.session.email ?? null, name: req.session.name ?? null, provider: req.session.provider }
        : null,
      // MCP get_status: the calling token's scopes and workspace (never the secret)
      token: req.apiKey?.scopes
        ? {
            id: req.apiKey.id,
            name: req.apiKey.name,
            kind: req.apiKey.kind,
            scopes: req.apiKey.scopes,
            workspaceId: req.apiKey.workspaceId ?? null,
            expiresAt: req.apiKey.expiresAt ?? null
          }
        : null
    });
  });

  app.get('/api/auth/oidc/status', policy({ public: 'ignore-credentials' }), (_req, res) => {
    res.json(oidcStatus());
  });

  app.get(
    '/api/auth/oidc/login',
    policy({ public: 'ignore-credentials' }),
    asyncHandler(async (_req, res) => {
      const { url } = await beginOidcLogin();
      res.redirect(url);
    })
  );

  app.get(
    '/api/auth/oidc/callback',
    policy({ public: 'ignore-credentials' }),
    asyncHandler(async (req, res) => {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        res.status(400).json({ error: 'Missing code/state' });
        return;
      }
      const result = await finishOidcLogin(code, state);
      const frontend =
        settingStr('MOCKORA_WEB_ORIGIN') || settingList('CORS_ORIGINS')[0] || 'http://127.0.0.1:3000';
      const redirect = new URL('/studio', frontend);
      redirect.searchParams.set('session', result.session);
      res.redirect(redirect.toString());
    })
  );

  app.get(
    '/api/routes/search',
    policy({}),
    asyncHandler(async (req: AuthedRequest, res) => {
      const workspaces = store.listWorkspaces();
      const workspaceId =
        typeof req.query.workspaceId === 'string'
          ? req.query.workspaceId
          : undefined;
      if (workspaceId) {
        // F1: a workspace a share-only session cannot see is answered like a missing one
        if (hiddenFromShareOnly(req, 'workspace', workspaceId, scopeLookup)) {
          res.status(404).json({ error: 'Not found', reason: 'not_found' });
          return;
        }
        const ws = workspaces.find((w) => w.id === workspaceId);
        if (forbidScoped(req, res, keyAllowsWorkspace(req, ws))) return;
      }
      const routes = (
        await store.searchRoutes({
          q: typeof req.query.q === 'string' ? req.query.q : undefined,
          workspaceId,
          method:
            typeof req.query.method === 'string' ? req.query.method : undefined,
          limit:
            typeof req.query.limit === 'string'
              ? Number(req.query.limit)
              : undefined
        })
      ).filter((hit) => {
        if (hiddenFromShareOnly(req, 'environment', hit.environmentId, scopeLookup)) return false;
        const env = store.get(hit.environmentId);
        return env
          ? keyAllowsEnvironment(req, env, workspaces)
          : keyAllowsWorkspace(
              req,
              workspaces.find((w) => w.id === hit.workspaceId)
            );
      });
      res.json({ routes, count: routes.length });
    })
  );

  app.get(
    '/api/auth/keys',
    policy({ role: 'admin', sessionOnly: true }),
    asyncHandler(async (_req, res) => {
      res.json({ keys: await keys.list() });
    })
  );

  app.post(
    '/api/auth/keys',
    policy({ role: 'admin', sessionOnly: true }),
    asyncHandler(async (req, res) => {
      // DE-1: the same field errors as every other create
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.name !== undefined && (typeof body.name !== 'string' || body.name.length > 80)) throw validationError('name', 'name must be text of at most 80 characters');
      if (body.role !== undefined && body.role !== 'admin' && body.role !== 'editor' && body.role !== 'viewer') throw validationError('role', 'role must be admin, editor or viewer');
      if (body.organizationId !== undefined && body.organizationId !== null && !store.listOrganizations().some((o) => o.id === body.organizationId)) {
        throw validationError('organizationId', 'organizationId must name an existing organization');
      }
      if (body.workspaceId !== undefined && body.workspaceId !== null && !store.listWorkspaces().some((w) => w.id === body.workspaceId)) {
        throw validationError('workspaceId', 'workspaceId must name an existing workspace');
      }
      const created = await keys.create({
        name: (typeof body.name === 'string' && body.name.trim()) || 'key',
        role: req.body?.role,
        organizationId: req.body?.organizationId,
        workspaceId: req.body?.workspaceId
      });
      res.status(201).json(created);
    })
  );

  // D3: admin role change for an issued key; tokens it created narrow at once
  app.patch(
    '/api/auth/keys/:id',
    policy({ role: 'admin', sessionOnly: true }),
    asyncHandler(async (req, res) => {
      const role = (req.body ?? {}).role;
      if (role !== 'admin' && role !== 'editor' && role !== 'viewer') {
        res.status(400).json({ error: 'role must be admin, editor or viewer', reason: 'validation_failed', field: 'role' });
        return;
      }
      if (!(await keys.setKeyRole(param(req.params.id, 'id'), role))) {
        res.status(404).json({ error: 'Key not found' });
        return;
      }
      res.json({ key: await keys.get(param(req.params.id, 'id')) });
    })
  );

  // D3: record a principal's role change or disable it (its tokens are revoked)
  app.put(
    '/api/auth/principals/:principal',
    policy({ role: 'admin', sessionOnly: true }),
    asyncHandler(async (req: AuthedRequest, res) => {
      if (callerRole(req) !== 'admin') {
        res.status(403).json({ error: 'Forbidden', needed: 'admin' });
        return;
      }
      const principal = param(req.params.principal, 'principal');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const role = body.role;
      if (role !== undefined && role !== 'admin' && role !== 'editor' && role !== 'viewer') {
        res.status(400).json({ error: 'role must be admin, editor or viewer', reason: 'validation_failed', field: 'role' });
        return;
      }
      if (body.disabled !== undefined && typeof body.disabled !== 'boolean') {
        res.status(400).json({ error: 'disabled must be a boolean', reason: 'validation_failed', field: 'disabled' });
        return;
      }
      if (principal.startsWith('key:') && role) await keys.setKeyRole(principal.slice(4), role as AuthRole);
      const state = await keys.setPrincipal(principal, {
        role: role as AuthRole | undefined,
        disabled: body.disabled as boolean | undefined
      });
      res.json({ principal, ...state });
    })
  );

  app.delete(
    '/api/auth/keys/:id',
    policy({ role: 'admin', sessionOnly: true }),
    asyncHandler(async (req, res) => {
      const ok = await keys.revoke(param(req.params.id, 'id'));
      if (!ok) {
        res.status(404).json({ error: 'Key not found' });
        return;
      }
      res.status(204).end();
    })
  );

  // ---- MCP §8: personal API tokens and the MCP audit view ----
  /** The role the caller acts with; anonymous is admin only when nothing enforces auth. */
  function callerRole(req: AuthedRequest): AuthRole | null {
    return req.role ?? (authEnforced() || rolesEnforced() ? null : 'admin');
  }

  /** D2: personal tokens are server-mode only, where auth is enforced. */
  function tokensEnabled() {
    return !isDesktopMode() && authEnforced();
  }

  /**
   * F1: the visibility rule for every list. An instance admin or editor, an
   * admin-assigned viewer, a viewer with no shares, and any API key keep
   * instance-wide lists (keys have their own org / workspace scope). A
   * share-only session (an unassigned viewer that holds memberships) lists
   * only what those memberships reach. Resolved once per request.
   */
  async function shareScopeOf(req: AuthedRequest): Promise<ShareScope | null> {
    if (req.shareScope !== undefined) return req.shareScope;
    let scope: ShareScope | null = null;
    if (req.session && req.role === 'viewer' && sharingEnabled()) {
      const principal = principalOf(req);
      const state = await keys.principalState(principal, true);
      if (state && !state.adminSet && !state.disabled) {
        const members = await sharing.membershipsOf(principal);
        if (members.length) scope = buildShareScope(members, store.list());
      }
    }
    req.shareScope = scope;
    return scope;
  }

  /** SH-1: sharing and invitations follow the same rule as personal tokens. */
  function sharingEnabled() {
    return tokensEnabled();
  }

  app.get(
    '/api/auth/tokens',
    policy({ tokens: false }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const role = callerRole(req);
      if (!role) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const tokens = await keys.list({
        kind: 'personal',
        ...(role === 'admin' ? {} : { createdBy: principalOf(req) })
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ tokens });
    })
  );

  app.post(
    '/api/auth/tokens',
    policy({ tokens: false }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const role = callerRole(req);
      if (!role) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      if (!tokensEnabled()) {
        // D2 / B2: desktop and unenforced modes use the desktop token file
        res.status(409).json({
          error: isDesktopMode()
            ? 'Mockora desktop needs no personal API token: the MCP server reads the local token file.'
            : 'Personal API tokens need sign-in. Set MOCKORA_AUTH_REQUIRED=true or configure OIDC SSO (MOCKORA_OIDC_*).',
          reason: 'tokens_require_server_mode'
        });
        return;
      }
      const creator = principalOf(req);
      if ((await keys.principalState(creator))?.disabled) {
        res.status(403).json({ error: 'This account is disabled', reason: 'principal_disabled' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
      if (!name) {
        res.status(400).json({ error: 'name is required', reason: 'validation_failed', field: 'name' });
        return;
      }
      const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : [];
      if (!scopes.length || !scopes.every(isApiTokenScope)) {
        res.status(400).json({
          error: 'scopes must be a non-empty list of read, write, traffic, destructive',
          reason: 'validation_failed',
          field: 'scopes'
        });
        return;
      }
      // M3 / M-T9: never beyond the creator's role
      const allowed = scopesAllowedForRole(role);
      const beyond = scopes.filter((s) => !allowed.includes(s));
      if (beyond.length) {
        res.status(403).json({
          error: `Your role (${role}) cannot grant: ${beyond.join(', ')}`,
          reason: 'scope_exceeds_role',
          allowed
        });
        return;
      }
      const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : '';
      // F1: a workspace a share-only session cannot see answers like a missing one
      const found = store.listWorkspaces().find((w) => w.id === workspaceId);
      const ws = found && !hiddenFromShareOnly(req, 'workspace', found.id, scopeLookup) ? found : undefined;
      if (!ws) {
        res.status(400).json({ error: 'workspaceId must name an existing workspace', reason: 'validation_failed', field: 'workspaceId' });
        return;
      }
      if (forbidScoped(req, res, keyAllowsWorkspace(req, ws))) return;
      const days = body.expiresInDays === undefined ? API_TOKEN_DEFAULT_DAYS : Number(body.expiresInDays);
      if (!Number.isFinite(days) || days <= 0 || days > API_TOKEN_MAX_DAYS) {
        res.status(400).json({
          error: `expiresInDays must be between 1 and ${API_TOKEN_MAX_DAYS}`,
          reason: 'validation_failed',
          field: 'expiresInDays'
        });
        return;
      }
      // D3: record the creator's role now, so a later drop narrows the token
      await keys.notePrincipalRole(creator, role);
      const created = await keys.create({
        name,
        role,
        kind: 'personal',
        scopes,
        workspaceId: ws.id,
        organizationId: null,
        expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
        createdBy: creator
      });
      res.setHeader('Cache-Control', 'no-store');
      // Shown once; only the hash is stored
      res.status(201).json({ token: created.key, secret: created.secret });
    })
  );

  app.delete(
    '/api/auth/tokens/:id',
    policy({ tokens: false }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const role = callerRole(req);
      if (!role) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const token = await keys.get(param(req.params.id, 'id'));
      if (!token || token.kind !== 'personal') {
        res.status(404).json({ error: 'Token not found' });
        return;
      }
      if (!roleAtLeast(role, 'admin') && token.createdBy !== principalOf(req)) {
        res.status(403).json({ error: 'Only the creator or an admin can revoke this token' });
        return;
      }
      await keys.revoke(token.id);
      res.status(204).end();
    })
  );

  app.get(
    '/api/audit',
    policy({ role: 'admin', sessionOnly: true }),
    asyncHandler(async (req: AuthedRequest, res) => {
      if (callerRole(req) !== 'admin') {
        res.status(403).json({ error: 'Forbidden', needed: 'admin' });
        return;
      }
      const q = req.query as Record<string, string | undefined>;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        entries: await audit.list({
          limit: q.limit ? Number(q.limit) : undefined,
          before: q.before,
          environmentId: q.environmentId
        })
      });
    })
  );

  // ---- SH-1 / SH-2: sharing, invitations, Settings → Email delivery ----
  mountSharingRoutes(app, {
    sharing,
    keys,
    audit,
    limiter: inviteLimiter,
    mailer: () => (mailer ??= createEmailProvider()),
    getEnv: (id) => store.get(id) ?? null,
    listWorkspaces: () => store.listWorkspaces(),
    callerRole,
    enabled: sharingEnabled
  });

  // ---- SSE realtime ----
  // R3-1: open streams with a credential, re-checked after any revocation
  // (this instance or another one, over the Redis bus) and on each heartbeat
  const sseStreams = new Map<express.Response, string>();
  async function recheckStream(res: express.Response, raw: string) {
    let ok: boolean;
    try {
      const who = await identify(keys, raw);
      ok = who.kind === 'session' || who.kind === 'key';
    } catch (err) {
      log.warn('sse.recheck_failed', { error: String((err as Error)?.message ?? err) });
      return;
    }
    if (ok || !sseStreams.has(res)) return;
    sseStreams.delete(res);
    try {
      res.write(`event: auth.revoked\ndata: ${JSON.stringify({ type: 'auth.revoked' })}\n\n`);
    } catch {
      /* already closed */
    }
    res.end();
  }
  const recheckStreams = () => {
    for (const [res, raw] of [...sseStreams]) void recheckStream(res, raw);
  };
  store.onAuthRevoked(recheckStreams);
  keys.onRevoked(() => void store.publishAuthRevoked());

  app.get('/api/events', policy({ public: true }), asyncHandler(async (req: AuthedRequest, res) => {
    if (authEnforced() && !req.apiKey && !req.session) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    // F1: a share-only session hears only about what it can list; refreshed on every heartbeat
    let eventScope = await shareScopeOf(req);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: heartbeat\ndata: ${JSON.stringify({ type: 'heartbeat', at: new Date().toISOString() })}\n\n`);
    studioBus.subscribe(res, scopeEventFilter(req, () => eventScope));
    const raw = req.apiKey || req.session ? extractBearer(req) : null;
    if (raw) sseStreams.set(res, raw);
    const ping = setInterval(() => {
      if (raw) void recheckStream(res, raw);
      if (req.session) {
        delete req.shareScope;
        void shareScopeOf(req).then((next) => (eventScope = next), () => undefined);
      }
      res.write(
        `event: heartbeat\ndata: ${JSON.stringify({ type: 'heartbeat', at: new Date().toISOString() })}\n\n`
      );
    }, 25_000);
    req.on('close', () => {
      clearInterval(ping);
      sseStreams.delete(res);
    });
  }));

  // ---- Control plane: organizations / workspaces ----
  /** R3-3: name (required) and slug (optional) of a new organization or workspace. */
  function nameFields(body: Record<string, unknown>, res: express.Response): { name: string; slug?: string } | null {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120) {
      res.status(400).json({ error: 'name must be 1-120 characters', reason: 'validation_failed', field: 'name' });
      return null;
    }
    if (body.slug !== undefined && (typeof body.slug !== 'string' || body.slug.length > 120)) {
      res.status(400).json({ error: 'slug must be a string of at most 120 characters', reason: 'validation_failed', field: 'slug' });
      return null;
    }
    return { name, ...(typeof body.slug === 'string' && body.slug.trim() ? { slug: body.slug.trim() } : {}) };
  }

  app.get('/api/organizations', policy({}), asyncHandler(async (req: AuthedRequest, res) => {
    await shareScopeOf(req);
    const workspaces = store.listWorkspaces();
    const organizations = filterOrganizations(req, store.listOrganizations(), workspaces);
    // issue 3: ?q, ?limit, ?cursor page the list; without them it is the full list as before
    const page = parsePageQuery(req.query as Record<string, unknown>, ['name']);
    if (!page) {
      res.json({ organizations });
      return;
    }
    const visible = filterWorkspaces(req, workspaces);
    const { items, nextCursor, total } = paginate(organizations, page, {
      key: (o) => o.name.toLowerCase(),
      text: (o) => `${o.name} ${o.slug}`
    });
    res.json({
      organizations: items.map((o) => ({ ...o, workspaceCount: visible.filter((w) => w.organizationId === o.id).length })),
      nextCursor,
      total,
      limit: page.limit
    });
  }));

  app.post(
    '/api/organizations',
    policy({ role: 'admin', tokens: false }),
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const fields = nameFields(body, res);
      if (!fields) return;
      const org = await store.createOrganization(fields);
      res.status(201).json(org);
    })
  );

  app.delete(
    '/api/organizations/:id',
    policy({ role: 'admin', tokens: false }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const id = param(req.params.id, 'id');
      const owned = store
        .listWorkspaces(id)
        .flatMap((ws) => store.list(ws.id));
      for (const env of owned) {
        await runtime.stop(env.id);
        await registry.unregister(env.id);
        await cleanupShares(req, env.id, 'all');
      }
      for (const ws of store.listWorkspaces(id)) {
        await sharing.removeWorkspace(ws.id).catch((err) => {
          log.warn('sharing.workspace_cleanup_failed', {
            workspaceId: ws.id,
            error: err instanceof Error ? err.message : String(err)
          });
        });
      }
      await sharing.removeOrganization(id).catch((err) => {
        log.warn('sharing.organization_cleanup_failed', {
          organizationId: id,
          error: err instanceof Error ? err.message : String(err)
        });
      });
      const ok = await store.deleteOrganization(id);
      if (!ok) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }
      for (const env of owned) {
        studioBus.publish({
          type: 'environment.deleted',
          environmentId: env.id
        });
      }
      res.status(204).end();
    })
  );

  app.get('/api/workspaces', policy({}), asyncHandler(async (req: AuthedRequest, res) => {
    await shareScopeOf(req);
    const organizationId =
      typeof req.query.organizationId === 'string'
        ? req.query.organizationId
        : undefined;
    const workspaces = filterWorkspaces(req, store.listWorkspaces(organizationId));
    const page = parsePageQuery(req.query as Record<string, unknown>);
    if (!page) {
      res.json({ workspaces });
      return;
    }
    // issue 3: "recent" is the newest change to the workspace or any of its environments
    const all = store.listWorkspaces();
    const orgNames = new Map(store.listOrganizations().map((o) => [o.id, o.name]));
    const envsOf = new Map(workspaces.map((w) => [w.id, filterEnvironments(req, store.list(w.id), all)]));
    const activity = (w: (typeof workspaces)[number]) =>
      (envsOf.get(w.id) ?? []).reduce((latest, e) => (e.updatedAt && e.updatedAt > latest ? e.updatedAt : latest), w.updatedAt || '');
    const { items, nextCursor, total } = paginate(workspaces, page, {
      key: (w, sort) => (sort === 'recent' ? activity(w) : w.name.toLowerCase()),
      text: (w) => `${w.name} ${w.slug} ${w.department ?? ''} ${orgNames.get(w.organizationId) ?? ''}`
    });
    res.json({
      workspaces: items.map((w) => ({
        ...w,
        organizationName: orgNames.get(w.organizationId) ?? null,
        environmentCount: envsOf.get(w.id)?.length ?? 0,
        lastActivityAt: activity(w) || null
      })),
      nextCursor,
      total,
      limit: page.limit
    });
  }));

  app.post(
    '/api/workspaces',
    policy({ role: 'editor', tokens: false }),
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const fields = nameFields(body, res);
      if (!fields) return;
      const organizationId = typeof body.organizationId === 'string' ? body.organizationId : '';
      if (!store.listOrganizations().some((o) => o.id === organizationId)) {
        res.status(400).json({ error: 'organizationId must name an existing organization', reason: 'validation_failed', field: 'organizationId' });
        return;
      }
      if (body.department !== undefined && typeof body.department !== 'string') {
        res.status(400).json({ error: 'department must be a string', reason: 'validation_failed', field: 'department' });
        return;
      }
      const workspace = await store.createWorkspace({
        ...fields,
        organizationId,
        ...(typeof body.department === 'string' ? { department: body.department.slice(0, 120) } : {}),
        ...(body.seedEnvironment === true ? { seedEnvironment: true } : {})
      });
      res.status(201).json(workspace);
    })
  );

  app.delete(
    '/api/workspaces/:id',
    policy({ role: 'editor', tokens: false }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const id = param(req.params.id, 'id');
      const owned = store.list(id);
      for (const env of owned) {
        await runtime.stop(env.id);
        await registry.unregister(env.id);
        await cleanupShares(req, env.id, 'all');
      }
      await sharing.removeWorkspace(id).catch((err) => {
        log.warn('sharing.workspace_cleanup_failed', {
          workspaceId: id,
          error: err instanceof Error ? err.message : String(err)
        });
      });
      const ok = await store.deleteWorkspace(id);
      if (!ok) {
        res.status(404).json({ error: 'Workspace not found' });
        return;
      }
      for (const env of owned) {
        studioBus.publish({
          type: 'environment.deleted',
          environmentId: env.id
        });
      }
      res.status(204).end();
    })
  );

  app.put(
    '/api/workspaces/:id/environments/reorder',
    policy({ role: 'editor' }),
    asyncHandler(async (req, res) => {
      const workspaceId = param(req.params.id, 'id');
      const ws = store.listWorkspaces().find((w) => w.id === workspaceId);
      if (!ws) {
        res.status(404).json({ error: 'Workspace not found' });
        return;
      }
      if (forbidScoped(req, res, keyAllowsWorkspace(req, ws))) return;
      // D-3 / A6: the reorder carries the workspace's envOrderVersion as If-Match
      const expected = parseIfMatch(req.header('if-match'));
      if (expected === undefined) {
        res.setHeader('ETag', `"${ws.envOrderVersion ?? 1}"`);
        res.status(428).json({
          error: 'If-Match header required (send the workspace envOrderVersion)',
          envOrderVersion: ws.envOrderVersion ?? 1
        });
        return;
      }
      if (expected === null) {
        res.status(400).json({ error: 'If-Match must be one order version ETag (e.g. "3") or *' });
        return;
      }
      const orderedIds = Array.isArray(req.body?.orderedIds)
        ? (req.body.orderedIds as unknown[]).filter(
            (id): id is string => typeof id === 'string'
          )
        : [];
      try {
        const result = await store.reorderEnvironments(
          workspaceId,
          orderedIds,
          expectedFrom(expected)
        );
        if (!result) {
          res.status(404).json({ error: 'Workspace not found' });
          return;
        }
        res.setHeader('ETag', `"${result.envOrderVersion}"`);
        res.json(result);
      } catch (err) {
        if (err instanceof OrderVersionConflictError) {
          res.setHeader('ETag', `"${err.currentVersion}"`);
          res.status(412).json({
            error: 'Environment order was changed by someone else; reload and retry',
            envOrderVersion: err.currentVersion,
            environments: err.environments
          });
          return;
        }
        throw err;
      }
    })
  );

  // ---- A4: workspace egress allow-list ----
  app.get('/api/workspaces/:id/egress', policy({ role: 'viewer' }), (req: AuthedRequest, res) => {
    const ws = store.listWorkspaces().find((w) => w.id === param(req.params.id, 'id'));
    if (!ws) {
      res.status(404).json({ error: 'Workspace not found' });
      return;
    }
    if (forbidScoped(req, res, keyAllowsWorkspace(req, ws))) return;
    res.json({
      allowHosts: ws.egressAllowList ?? [],
      enforced: !isDesktopMode(),
      allowPrivate: settingBool('MOCKORA_ALLOW_PRIVATE_EGRESS')
    });
  });

  app.put(
    '/api/workspaces/:id/egress',
    policy({ role: 'admin', tokens: false }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const ws = store.listWorkspaces().find((w) => w.id === param(req.params.id, 'id'));
      if (!ws) {
        res.status(404).json({ error: 'Workspace not found' });
        return;
      }
      if (forbidScoped(req, res, keyAllowsWorkspace(req, ws))) return;
      const hosts = normalizeAllowList(req.body?.allowHosts);
      if (!hosts) {
        res.status(400).json({ error: 'allowHosts must be an array of host names' });
        return;
      }
      const updated = await store.setWorkspaceEgressAllowList(ws.id, hosts);
      res.json({ allowHosts: updated?.egressAllowList ?? hosts });
    })
  );

  // ---- Environments ----
  app.get('/api/environments', policy({}), asyncHandler(async (req: AuthedRequest, res) => {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    await shareScopeOf(req);
    const workspaces = store.listWorkspaces();
    if (workspaceId) {
      const ws = workspaces.find((w) => w.id === workspaceId);
      if (forbidScoped(req, res, keyAllowsWorkspace(req, ws))) return;
    }
    const environments = filterEnvironments(
      req,
      store.list(workspaceId),
      workspaces
    );
    res.json({
      environments,
      statuses: runtime.listStatuses(environments),
      workspaces: filterWorkspaces(req, workspaces),
      organizations: filterOrganizations(
        req,
        store.listOrganizations(),
        workspaces
      ),
      store: store.stats(),
      authRequired: keys.authRequired(),
      // U3: the role the Studio acts with per environment (shares included),
      // so edit controls can be turned off where a save would be refused
      roles: await effectiveEnvRoles(req, environments)
    });
  }));

  async function effectiveEnvRoles(req: AuthedRequest, environments: { id: string }[]) {
    const base: AuthRole | null = req.role ?? (authEnforced() || rolesEnforced() ? null : 'admin');
    const out: Record<string, AuthRole | null> = {};
    for (const env of environments) {
      const shared = base === 'admin' || base === 'editor' ? null : await shareRoleFor(req, env.id);
      out[env.id] = shared === 'editor' ? 'editor' : base ?? shared;
    }
    return out;
  }

  app.get('/api/runtime/statuses', policy({}), asyncHandler(async (req: AuthedRequest, res) => {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    await shareScopeOf(req);
    const workspaces = store.listWorkspaces();
    const environments = filterEnvironments(
      req,
      store.list(workspaceId),
      workspaces
    );
    res.setHeader('Cache-Control', 'no-store');
    const statuses = runtime.listStatuses(environments);
    res.json({ statuses, store: store.stats() });
  }));

  app.post(
    '/api/environments',
    policy({ role: 'editor', refine: envCreateScopes }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const workspaces = store.listWorkspaces();
      const targetWsId =
        typeof req.body?.workspaceId === 'string'
          ? req.body.workspaceId
          : workspaces[0]?.id;
      const ws = workspaces.find((w) => w.id === targetWsId);
      if (forbidScoped(req, res, keyAllowsWorkspace(req, ws))) return;
      const badEnv = checkEnvironment(req.body ?? {});
      if (badEnv) throw badEnv;
      if (rejectBadHeaders(res, req.body)) return;
      if (rejectBadRoutePaths(res, req.body)) return;
      // D8 / M7: same save-time egress check as PUT for API tokens
      const target = (req.body as { cassetteTargetBaseUrl?: unknown } | undefined)?.cassetteTargetBaseUrl;
      if (req.apiKey?.scopes && typeof target === 'string' && target.trim() && ws) {
        const policy = store.egressPolicyForWorkspace(ws.id);
        if (policy.enforce) {
          try {
            await resolveEgressTarget(target.trim(), policy);
          } catch (err) {
            if (err instanceof EgressDeniedError && err.reason !== 'dns_failed') {
              res.status(403).json({ error: err.message, reason: 'egress_denied', detail: err.reason });
              return;
            }
            if (!(err instanceof EgressDeniedError)) throw err;
          }
        }
      }
      const env = await store.create(req.body ?? {});
      studioBus.publish({
        type: 'environment.changed',
        environmentId: env.id,
        workspaceId: env.workspaceId
      });
      res.status(201).json(env);
    })
  );

  app.get('/api/environments/:id', policy({}), (req: AuthedRequest, res) => {
    const env = scopedEnv(req, res);
    if (!env) return;
    if (
      forbidScoped(
        req,
        res,
        keyAllowsEnvironment(req, env, store.listWorkspaces())
      )
    ) {
      return;
    }
    res.setHeader('ETag', envEtag(env));
    res.json({
      environment: env,
      status: runtime.status(env.id, env)
    });
  });

  app.put(
    '/api/environments/:id',
    policy({ role: 'editor', refine: envUpdateScopes, share: shareEnvUpdate }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const current = store.get(param(req.params.id, 'id'));
      if (!current) {
        res.status(404).json({ error: 'Environment not found' });
        return;
      }
      if (
        forbidScoped(
          req,
          res,
          keyAllowsEnvironment(req, current, store.listWorkspaces())
        )
      ) {
        return;
      }
      // A6: PUT (settings, folders, reorder) requires the version as If-Match
      const expected = parseIfMatch(req.header('if-match'));
      if (expected === undefined) {
        res.setHeader('ETag', envEtag(current));
        res.status(428).json({
          error: 'If-Match header required (send the ETag from GET /api/environments/:id)',
          version: current.version
        });
        return;
      }
      if (expected === null) {
        res.status(400).json({ error: 'If-Match must be one environment version ETag (e.g. "3") or *' });
        return;
      }
      const invalid = validateTrafficPatch(req.body);
      if (invalid) {
        res.status(400).json({ error: invalid });
        return;
      }
      const badEnv = checkEnvironment(req.body ?? {});
      if (badEnv) throw badEnv;
      if (rejectBadHeaders(res, req.body)) return;
      if (rejectBadRoutePaths(res, req.body, current)) return;
      // MCP M-T5 / M-T6: for API tokens (set_cassette_target) a new target
      // is checked against the A4 allow-list and private/metadata ranges when
      // saved (nothing is fetched). Studio may still save first and
      // allow-list later; RECORD re-checks and pins on every request.
      const target = (req.body as { cassetteTargetBaseUrl?: unknown } | undefined)?.cassetteTargetBaseUrl;
      if (
        req.apiKey?.scopes &&
        typeof target === 'string' &&
        target.trim() &&
        target !== current.cassetteTargetBaseUrl
      ) {
        const policy = store.egressPolicyFor(current.id);
        if (policy.enforce) {
          try {
            await resolveEgressTarget(target.trim(), policy);
          } catch (err) {
            if (err instanceof EgressDeniedError && err.reason !== 'dns_failed') {
              res.status(403).json({ error: err.message, reason: 'egress_denied', detail: err.reason });
              return;
            }
            if (!(err instanceof EgressDeniedError)) throw err;
          }
        }
      }
      // D-4: what is running before the save (the reloader may apply it first)
      const runningBefore = runtime.getRunningServer(current.id);
      const previousEpoch = runningBefore?.sessionEpoch ?? null;
      const previousListen = listenConfigKey(current);
      let env: EnvironmentDefinition | null;
      try {
        env = await store.update(
          param(req.params.id, 'id'),
          req.body as Partial<EnvironmentDefinition>,
          expectedFrom(expected)
        );
      } catch (err) {
        if (err instanceof VersionConflictError) {
          res.setHeader('ETag', envEtag(err.current));
          res.status(412).json({
            error: 'Environment was changed by someone else; reload and retry',
            version: err.current.version,
            environment: err.current
          });
          return;
        }
        throw err;
      }
      if (!env) {
        res.status(404).json({ error: 'Environment not found' });
        return;
      }
      // decision 7: removed folders take their shares and open invitations with them
      const keptFolders = new Set((env.folders ?? []).map((f) => f.id));
      const goneFolders = (current.folders ?? []).map((f) => f.id).filter((id) => !keptFolders.has(id));
      if (goneFolders.length) await cleanupShares(req, current.id, goneFolders);
      res.setHeader('ETag', envEtag(env));
      studioBus.publish({
        type: 'environment.changed',
        environmentId: env.id,
        workspaceId: env.workspaceId
      });
      // D-4: apply now (idempotent with the reloader) so the response can say
      // whether the listener restarted and which replay session is current.
      const latest = store.get(env.id) ?? env;
      const applied = await runtime.apply(latest);
      const sessionEpoch = runtime.getRunningServer(env.id)?.sessionEpoch ?? null;
      const restarted = Boolean(runningBefore) && listenConfigKey(latest) !== previousListen;
      const sessionReset = Boolean(runningBefore) && previousEpoch !== sessionEpoch;
      if (restarted) {
        await registry
          .register(latest.id, latest.port, runtime.status(latest.id, latest).fencingToken)
          .catch(() => undefined);
        studioBus.publish({ type: 'runtime.status', statuses: [runtime.status(latest.id, latest)] });
      }
      if (sessionEpoch) res.setHeader('X-Mockora-Session', sessionEpoch);
      res.json({
        environment: env,
        status: runtime.status(env.id, latest),
        runtime: {
          running: applied.running,
          restarted,
          sessionReset,
          ...(restarted
            ? { reason: 'listen_config_changed' }
            : sessionReset
              ? {
                  reason:
                    (current.trafficMode ?? 'mock') !== (latest.trafficMode ?? 'mock')
                      ? 'traffic_mode_changed'
                      : 'session_reset'
                }
              : {}),
          previousEpoch,
          sessionEpoch
        }
      });
    })
  );

  app.delete(
    '/api/environments/:id',
    policy({ role: 'editor', scopes: ['destructive'] }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const current = store.get(param(req.params.id, 'id'));
      if (!current) {
        res.status(404).json({ error: 'Environment not found' });
        return;
      }
      if (
        forbidScoped(
          req,
          res,
          keyAllowsEnvironment(req, current, store.listWorkspaces())
        )
      ) {
        return;
      }
      // M5 / D5: If-Match is required (428 when missing); a stale one never deletes
      const expected = parseIfMatch(req.header('if-match'));
      if (expected === undefined) {
        res.setHeader('ETag', envEtag(current));
        res.status(428).json({
          error: 'If-Match header required (send the ETag from GET /api/environments/:id)',
          reason: 'version_required',
          version: current.version
        });
        return;
      }
      if (expected === null) {
        res.status(400).json({ error: 'If-Match must be one environment version ETag (e.g. "3") or *' });
        return;
      }
      if (typeof expected === 'number' && expected !== current.version) {
        res.setHeader('ETag', envEtag(current));
        res.status(412).json({
          error: 'Environment was changed by someone else; reload and retry',
          version: current.version
        });
        return;
      }
      await runtime.stop(param(req.params.id, 'id'));
      await registry.unregister(param(req.params.id, 'id'));
      // RB-10 / B10: the runtime-state backup goes with the environment
      await runtime.removeRuntimeBackup(param(req.params.id, 'id'));
      const ok = await store.remove(param(req.params.id, 'id'));
      if (!ok) {
        res.status(404).json({ error: 'Environment not found' });
        return;
      }
      await cleanupShares(req, current.id, 'all');
      studioBus.publish({
        type: 'environment.deleted',
        environmentId: param(req.params.id, 'id')
      });
      res.status(204).end();
    })
  );

  // D-1 / A6: route, data and callback writes are versioned (If-Match) and
  // computed from the locked row, like PUT /api/environments/:id.
  app.post(
    '/api/environments/:id/routes',
    policy({ role: 'editor', share: shareRouteWrite }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      const badRoute = checkRoute(req.body ?? {});
      if (badRoute) throw badRoute;
      if (rejectBadHeaders(res, req.body)) return;
      const route = createDefaultRoute(req.body as Partial<RouteDefinition>);
      if (rejectBadRoutePaths(res, route, null, {})) return;
      const next = await versionedWrite(req, res, env, (current) => ({
        routes: [...current.routes, route]
      }));
      if (next) res.status(201).json(next);
    })
  );

  app.put(
    '/api/environments/:id/routes/:routeId',
    policy({ role: 'editor', share: shareRouteWrite }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      const routeId = param(req.params.routeId, 'routeId');
      const badRoute = checkRoute(req.body ?? {});
      if (badRoute) throw badRoute;
      if (rejectBadHeaders(res, { ...(req.body as object), id: routeId })) return;
      if (rejectBadRoutePaths(res, req.body, null, { routeId })) return;
      const next = await versionedWrite(req, res, env, (current) => {
        if (!current.routes.some((r) => r.id === routeId)) {
          throw new PatchNotFoundError('Route not found');
        }
        return {
          routes: current.routes.map((r) =>
            r.id === routeId ? createDefaultRoute({ ...r, ...req.body, id: r.id }) : r
          )
        };
      });
      if (next) res.json(next);
    })
  );

  app.delete(
    '/api/environments/:id/routes/:routeId',
    policy({ role: 'editor', scopes: ['destructive'] }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      const routeId = param(req.params.routeId, 'routeId');
      const next = await versionedWrite(req, res, env, (current) => ({
        routes: current.routes.filter((r) => r.id !== routeId)
      }));
      if (next) res.json(next);
    })
  );

  app.put(
    '/api/environments/:id/data',
    // R2: a wholesale replace is destructive for every principal
    policy({ role: 'editor', scopes: ['destructive'] }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (!Array.isArray(req.body)) {
        res.status(400).json({ error: 'Body must be an array of data buckets' });
        return;
      }
      const data = req.body as DataBucket[];
      const next = await versionedWrite(req, res, env, { data });
      if (next) res.json(next);
    })
  );

  app.put(
    '/api/environments/:id/callbacks',
    policy({ role: 'editor' }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (!Array.isArray(req.body)) {
        res.status(400).json({ error: 'Body must be an array of callbacks' });
        return;
      }
      const callbacks = req.body as CallbackDefinition[];
      const next = await versionedWrite(req, res, env, { callbacks });
      if (next) res.json(next);
    })
  );

  app.post(
    '/api/environments/:id/start',
    policy({ role: 'editor', share: true }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      let status;
      try {
        status = await runtime.start(env);
      } catch (err) {
        if (err instanceof LeaseHeldError) {
          // A2 / X28: another instance owns it; the registry key is untouched
          const owner = await registry.resolve(env.id);
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.holder.ttlMs / 1000))));
          res.status(409).json({
            error: err.message,
            reason: err.reason,
            owner: owner ? { podId: owner.podId, gatewayPath: `/m/${env.id}` } : null,
            leaseTtlMs: err.holder.ttlMs
          });
          return;
        }
        throw err;
      }
      // A2: register (and mark desired) before answering, so the takeover
      // loop and other instances see the owner as soon as the client does.
      await registry.register(env.id, status.port, status.fencingToken).catch(() => undefined);
      res.json(status);
      studioBus.publish({
        type: 'runtime.status',
        statuses: [status]
      });
    })
  );

  app.post(
    '/api/environments/:id/stop',
    policy({ role: 'editor', share: true }),
    asyncHandler(async (req, res) => {
      const scoped = scopedEnv(req, res);
      if (!scoped) return;
      const id = scoped.id;
      // A2: no longer desired anywhere, then stop it wherever it runs.
      // unregister tells every other pod to stop and drops their registrations.
      let broadcast = false;
      try {
        await registry.unregister(id);
        broadcast = registry.shared;
      } catch {
        /* Redis blip: still stop the local mock */
      }
      const local = await runtime.stop(id);
      const ok = local || broadcast;
      const env = store.get(id);
      const status = env ? runtime.status(env.id, env) : null;
      res.json({ stopped: ok, status });
      if (status) {
        studioBus.publish({ type: 'runtime.status', statuses: [status] });
      }
    })
  );

  /**
   * A2: cassette state (session, gate, in-memory entries) lives on the owner.
   * A non-owner forwards cassette calls to the owner's API; during a
   * failover gap it answers 503 with Retry-After: 2. Returns true if handled.
   */
  const FORWARDED = 'x-mockora-forwarded-by';
  async function onOwner(req: AuthedRequest, res: Response, env: EnvironmentDefinition) {
    if (!lease.enabled || runtime.getRunningServer(env.id)) return false;
    const target = await resolveOwner(env.id, env, { store, runtime, registry, lease });
    if (target.kind === 'none' || target.kind === 'local') return false;
    if (target.kind === 'gap' || !target.apiBase || req.header(FORWARDED)) {
      res.setHeader('Retry-After', '2');
      // B13 / N-2: same shape as the /m gateway's failover gap: reason
      // failover_in_progress, the cause (e.g. redis_unavailable) in detail
      res.status(503).json({
        error: 'Environment is failing over to another instance; retry shortly',
        reason: 'failover_in_progress',
        ...(target.kind === 'gap' ? { detail: target.detail } : {})
      });
      return true;
    }
    const headers: Record<string, string> = { [FORWARDED]: registry.podId };
    for (const h of ['authorization', 'content-type', 'cookie', 'if-match', 'x-api-key']) {
      const v = req.header(h);
      if (v) headers[h] = v;
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined;
    try {
      const upstream = await fetch(`${target.apiBase}${req.originalUrl}`, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body) : undefined,
        redirect: 'manual'
      });
      res.status(upstream.status);
      for (const h of ['content-type', 'etag', 'retry-after', 'cache-control']) {
        const v = upstream.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      res.setHeader('X-Mockora-Served-By', 'owner');
      res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch (err) {
      // R3-3: the cause stays in the server log (it names internal hosts)
      log.warn('owner.forward_failed', { environmentId: env.id, error: err instanceof Error ? err.message : String(err) });
      res.setHeader('Retry-After', '2');
      res.status(503).json({
        error: 'Environment owner is unreachable; retry shortly',
        reason: 'failover_in_progress',
        detail: 'owner_unreachable'
      });
    }
    return true;
  }

  // ---- Cassettes (A1, P-7, SS-2) ----
  async function cassetteView(env: EnvironmentDefinition, redact = false) {
    const running = runtime.getRunningServer(env.id);
    const raw = running ? running.getCassette() : await store.cassettes.load(env.id);
    const cassette = redact ? redactCassette(raw) : raw;
    const bytes = cassette.interactions.reduce((n, i) => n + interactionBytes(i), 0);
    return {
      cassette,
      stats: { entries: cassette.interactions.length, bytes },
      limits: CASSETTE_LIMITS,
      trafficMode: env.trafficMode ?? 'mock',
      cassetteMatchMode: env.cassetteMatchMode ?? 'occurrence',
      cassetteTargetBaseUrl: env.cassetteTargetBaseUrl ?? '',
      session: running ? running.cassetteSessionView() : null
    };
  }

  app.get(
    '/api/environments/:id/cassette',
    policy({ role: 'viewer' }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json(await cassetteView(env, redactsTraffic(req)));
    })
  );

  app.put(
    '/api/environments/:id/cassette',
    policy({ role: 'editor', scopes: ['destructive'] }),
    (req, res, next) => {
      // Scope check before reading a (large) body
      if (!scopedEnv(req, res)) return;
      cassetteJson(req, res, (err?: unknown) => {
        if (!err) return next();
        const status = (err as { status?: number }).status ?? 400;
        res.status(status === 413 ? 413 : 400).json({
          error: status === 413 ? 'Cassette upload too large' : 'Malformed JSON'
        });
      });
    },
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      const body = req.body as { cassette?: unknown } | undefined;
      const raw = body && typeof body === 'object' && 'cassette' in body ? body.cassette : body;
      // D4: a redacted read must not be written back as if it were real data
      if (redactsTraffic(req) && mentionsRedacted(raw)) {
        res.status(400).json({
          error: 'The cassette contains [redacted] placeholders; upload the original recording instead',
          reason: 'redacted_value'
        });
        return;
      }
      const checked = validateCassetteDocument(raw);
      if (!checked.ok) {
        // X22: existing cassette left unchanged
        res.status(checked.status).json({ error: checked.error });
        return;
      }
      // SS-2: upload resets the replay session. D-8: a running mock gates
      // in-flight RECORD appends around the durable replace.
      const running = runtime.getRunningServer(env.id);
      const persist = () => store.cassettes.replace(env.id, checked.document);
      if (running) await running.replaceCassette(checked.document, persist);
      else await persist();
      res.json(await cassetteView(env, redactsTraffic(req)));
    })
  );

  app.delete(
    '/api/environments/:id/cassette',
    policy({ role: 'editor', scopes: ['destructive'] }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      // SS-2: clearing resets the replay session (D-8: gated like upload)
      const running = runtime.getRunningServer(env.id);
      const persist = () => store.cassettes.clear(env.id);
      if (running) await running.replaceCassette(createEmptyCassette(), persist);
      else await persist();
      res.json(await cassetteView(env));
    })
  );

  app.post(
    '/api/environments/:id/cassette/reset-session',
    policy({ role: 'editor' }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      const running = runtime.getRunningServer(env.id);
      const epoch = running ? await running.resetCassetteSession() : null;
      res.json({ ok: true, session: epoch ? { epoch } : null });
    })
  );

  // ---- §14: request journal, verify, scenarios (CV-2..CV-4, SQ-5/6) ----
  // CV-8: state lives on the A2 owner; a non-owner forwards (onOwner), a
  // stopped mock has no journal. Admin calls are never journaled (V16).
  /** D7: journal page cursor, opaque to clients (base64url JSON). */
  function encodeJournalCursor(c: { epoch: string; beforeSeq: number }) {
    return Buffer.from(JSON.stringify({ v: 1, e: c.epoch, b: c.beforeSeq })).toString('base64url');
  }
  function decodeJournalCursor(raw: string): { epoch: string; beforeSeq: number } | null {
    try {
      const o = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { v?: unknown; e?: unknown; b?: unknown };
      if (o.v !== 1 || typeof o.e !== 'string' || typeof o.b !== 'number' || !Number.isInteger(o.b) || o.b < 0) return null;
      return { epoch: o.e, beforeSeq: o.b };
    } catch {
      return null;
    }
  }

  function runningOr409(res: Response, envId: string) {
    const running = runtime.getRunningServer(envId);
    if (!running) {
      res.status(409).json({ error: 'The mock is not running', reason: 'mock_not_running' });
      return null;
    }
    return running;
  }

  app.post(
    '/api/environments/:id/verify',
    // R3-2: a secret header VALUE matcher needs `write` (refine); every token
    // verify counts against the shared limiter
    policy({ role: 'viewer', scopes: ['traffic'], refine: verifyScopes, write: false, limited: true }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      for (const field of ['headers', 'query'] as const) {
        const m = body[field];
        if (m && typeof m === 'object' && Object.values(m as Record<string, unknown>).some(isRedactedLiteral)) {
          res.status(400).json({
            error: `A ${field} matcher cannot be the literal [REDACTED]: it would match any secret. Match the value you sent, or use true for "present".`,
            reason: 'redacted_literal_not_allowed'
          });
          return;
        }
      }
      // sessions and keys: a secret value matcher needs editor (tokens: write, above)
      const secret = secretValueMatchers(body);
      if (secret.length && !req.apiKey?.scopes && rolesEnforced()) {
        const role = req.session?.role ?? req.apiKey?.role;
        if (!role || !roleAtLeast(role, 'editor')) {
          res.status(403).json({ error: 'Matching a secret header value needs the editor role', reason: 'forbidden', needed: 'editor', headers: secret });
          return;
        }
      }
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      const running = runningOr409(res, env.id);
      if (!running) return;
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await running.verify((req.body ?? {}) as VerifyRequest);
        res.json(redactsTraffic(req) ? redactVerifyResult(result) : result);
      } catch (err) {
        if (err instanceof AuthorityUnavailableError) {
          res.setHeader('Retry-After', String(err.retryAfterSec));
          res.status(503).json({
            error: 'Runtime state authority unavailable; retry shortly',
            reason: 'authority_unavailable'
          });
          return;
        }
        if (err instanceof JournalEpochChangedError) {
          res.status(409).json({
            error: err.message,
            reason: err.code,
            epoch: err.currentEpoch,
            requestedEpoch: err.requestedEpoch ?? null
          });
          return;
        }
        if (err instanceof VerifyInputError) {
          res.status(400).json({ error: err.message, reason: err.reason });
          return;
        }
        throw err;
      }
    })
  );

  app.get(
    '/api/environments/:id/requests',
    policy({ role: 'viewer', scopes: ['traffic'], limited: true }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      const running = runningOr409(res, env.id);
      if (!running) return;
      const q = req.query as Record<string, string | undefined>;
      // CV-9 / CV-10: an unknown matchedBy is a 400, not a silently unfiltered list
      if (q.matchedBy && !JOURNAL_MATCHED_BY.includes(q.matchedBy as JournalMatchedBy)) {
        res.status(400).json({ error: 'matchedBy must be route, cassette, miss or proxy', reason: 'invalid_verify_request' });
        return;
      }
      const matchedBy = q.matchedBy ? (q.matchedBy as JournalMatchedBy) : undefined;
      // D7: opaque cursor (older pages). No cursor = the newest page, as before.
      let beforeSeq: number | undefined;
      if (q.cursor) {
        const c = decodeJournalCursor(q.cursor);
        if (!c) {
          res.status(400).json({ error: 'cursor is not a value this API returned', reason: 'invalid_cursor' });
          return;
        }
        const epoch = (await running.listRequests({ limit: 1 })).epoch;
        if (c.epoch !== epoch) {
          res.status(409).json({
            error: 'The journal was reset or failed over since this cursor was issued',
            reason: 'journal_epoch_changed',
            epoch,
            requestedEpoch: c.epoch
          });
          return;
        }
        beforeSeq = c.beforeSeq;
      }
      res.setHeader('Cache-Control', 'no-store');
      let listedPage;
      try {
        listedPage = await running.listRequests({
          unmatched: q.unmatched === 'true' || q.unmatched === '1',
          matchedBy,
          // R3-6: a page is at most MAX_ROWS (200); larger asks are clamped, not
          // rejected, and nextCursor reaches the rest
          limit: Math.min(Math.max(1, Math.floor(Number(q.limit)) || MAX_ROWS), MAX_ROWS),
          beforeSeq
        });
      } catch (err) {
        if (err instanceof AuthorityUnavailableError) {
          res.setHeader('Retry-After', String(err.retryAfterSec));
          res.status(503).json({
            error: 'Runtime state authority unavailable; retry shortly',
            reason: 'authority_unavailable'
          });
          return;
        }
        throw err;
      }
      const { more, ...listed } = listedPage;
      const first = listed.requests[0];
      const nextCursor = more && first ? encodeJournalCursor({ epoch: listed.epoch, beforeSeq: first.seq }) : null;
      res.json({
        ...listed,
        requests: redactsTraffic(req) ? listed.requests.map(redactJournalEntry) : listed.requests,
        nextCursor
      });
    })
  );

  app.delete(
    '/api/environments/:id/requests',
    policy({ role: 'editor', scopes: ['destructive'] }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      const running = runningOr409(res, env.id);
      if (!running) return;
      // CV-11: journal only; RB-9: the backup is cleared before we answer
      res.json({ ok: true, ...(await running.resetJournal()) });
    })
  );

  app.get(
    '/api/environments/:id/scenarios',
    policy({ role: 'viewer', scopes: ['traffic'] }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      const running = runtime.getRunningServer(env.id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(
        running
          ? { running: true, ...(await running.scenarioView()) }
          : { running: false, scenarios: {}, routes: [] }
      );
    })
  );

  app.post(
    '/api/environments/:id/scenarios/reset',
    policy({ role: 'editor', scopes: ['destructive'] }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      if (await onOwner(req, res, env)) return;
      const running = runningOr409(res, env.id);
      if (!running) return;
      const name = typeof (req.body as { name?: unknown } | undefined)?.name === 'string'
        ? String((req.body as { name: string }).name).trim() || undefined
        : undefined;
      // SQ-5 / CV-11: scenarios and sequences only; the journal is untouched
      res.json({ ok: true, ...(await running.resetScenarios(name)) });
    })
  );

  // ---- A4: environment access token (RECORD/REPLAY in server mode) ----
  app.get(
    '/api/environments/:id/token',
    policy({ role: 'editor', tokens: false }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      res.json({
        ...(await store.envTokenInfo(env.id)),
        required: !isDesktopMode(),
        header: 'X-Mockora-Env-Token'
      });
    })
  );

  app.post(
    '/api/environments/:id/token/rotate',
    policy({ role: 'editor', scopes: ['traffic'] }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      const created = await store.rotateEnvToken(env.id);
      res.setHeader('Cache-Control', 'no-store');
      // Shown once; only the hash is stored.
      res.status(201).json({ ...created, header: 'X-Mockora-Env-Token' });
    })
  );

  app.get('/api/environments/:id/logs', policy({ role: 'viewer' }), (req, res) => {
    const env = scopedEnv(req, res);
    if (!env) return;
    const logs = runtime.getLogs(env.id);
    res.json({ logs: redactsTraffic(req) ? logs.map(redactLogEntry) : logs });
  });

  app.delete(
    '/api/environments/:id/logs',
    policy({ role: 'editor', scopes: ['destructive'] }),
    (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      const environmentId = env.id;
      runtime.clearLogs(environmentId);
      studioBus.publish({ type: 'log.cleared', environmentId });
      res.status(204).end();
    }
  );

  app.post(
    '/api/environments/:id/logs/:logId/mock',
    policy({ role: 'editor', share: true }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      const entry = runtime.getLogs(env.id).find((l) => l.id === param(req.params.logId, 'logId'));
      if (!entry) {
        res.status(404).json({ error: 'Log not found' });
        return;
      }
      if (entry.mode === 'callback') {
        res.status(400).json({ error: 'Callback deliveries cannot be turned into a mock route', reason: 'callback_log' });
        return;
      }
      // D4: a token caller cannot launder raw traffic into a readable route
      const route = routeFromLog(redactsTraffic(req) ? redactLogEntry(entry) : entry);
      // Append-only: atomic under the row lock; If-Match checked when sent
      const next = await versionedWrite(
        req,
        res,
        env,
        (current) => ({ routes: [...current.routes, route] }),
        { optional: true }
      );
      if (next) res.status(201).json({ environment: next, route });
    })
  );

  app.post(
    '/api/environments/:id/import/openapi',
    policy({ role: 'editor', share: true }),
    asyncHandler(async (req, res) => {
      const env = scopedEnv(req, res);
      if (!env) return;
      const source = typeof req.body === 'string' ? req.body : req.body?.source;
      // B2: generate and check everything first (yielding to the event loop);
      // nothing is saved unless the whole import fits the budget.
      let result: OpenApiImportResult;
      try {
        result = await importOpenApiAsync(typeof source === 'string' ? source : '', env);
      } catch (err) {
        if (err instanceof OpenApiImportError) {
          res.status(400).json({ error: err.message, reason: err.code, ...(err.path ? { path: err.path } : {}) });
          return;
        }
        throw err;
      }
      // U1: routes matching an existing method + path are skipped, or with
      // replace: true refreshed in place (id, folder, user responses kept).
      const replace = typeof req.body === 'object' && req.body !== null && (req.body as { replace?: unknown }).replace === true;
      let merge: ImportMergeResult | undefined;
      // Atomic under the row lock; If-Match checked when sent
      const next = await versionedWrite(
        req,
        res,
        env,
        (current) => {
          merge = mergeImportedRoutes(current.routes, result.routes, replace);
          return { routes: merge.routes };
        },
        { optional: true }
      );
      // M3: the summary is part of the JSON body (no header size limit)
      if (next && merge) {
        res.json({
          environment: next,
          summary: { ...result.summary, routes: merge.added.length, skipped: merge.skipped, replaced: merge.replaced }
        });
      }
    })
  );

  app.get('/api/environments/:id/export/openapi', policy({}), (req, res) => {
    const env = scopedEnv(req, res);
    if (!env) return;
    res.type('text/yaml').send(exportOpenApi(env));
  });

  app.get('/api/environments/:id/export/json', policy({}), (req, res) => {
    const env = scopedEnv(req, res);
    if (!env) return;
    res.json(env);
  });

  app.use(apiNotFound);
  app.use(errorHandler);
  writeManifest(routes);

  // A4: desktop/local mode serves /m (and the API) on loopback only.
  const bindHost =
    settingStr('MOCKORA_BIND_HOST') || (isDesktopMode() ? '127.0.0.1' : undefined);
  const onListen = () => {
    const stats = store.stats();
    log.info('api.listen', {
      port: PORT,
      mode: stats.mode,
      cacheSize: stats.cacheSize,
      redis: stats.redis,
      authRequired: keys.authRequired(),
      gateway: `/m/:environmentId`,
      bindHost: bindHost ?? 'all'
    });
  };
  const server = bindHost
    ? app.listen(PORT, bindHost, onListen)
    : app.listen(PORT, onListen);
  configureServerTimeouts(server);
  // WebSocket handshakes never reach Express; they arrive on the HTTP upgrade event.
  attachGatewayUpgrade(server, { store, runtime, registry, lease });
}

main().catch((error) => {
  log.error('api.fatal', {
    error: error instanceof Error ? error.message : String(error)
  });
  process.exit(1);
});
