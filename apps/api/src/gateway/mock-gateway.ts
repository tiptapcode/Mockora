import type { Express, Request, Response } from 'express';
import { policy } from '../auth/route-policy.js';
import type { EnvironmentDefinition } from '@mockora/shared';
import http from 'node:http';
import { param } from '../http-params.js';
import type { EnvironmentStore } from '../store.js';
import type { RuntimeManager } from '../runtime-manager.js';
import type { RuntimeRegistry } from './runtime-registry.js';
import type { EnvLeaseManager } from './env-lease.js';
import { log } from '../ops/logger.js';

/**
 * Path-based mock gateway: /m/:environmentId/*
 * Lets clients hit one stable port instead of many per-env ports.
 * Resolves upstream via local RuntimeManager or Redis registry (multi-pod).
 */
type GatewayDeps = {
  store: EnvironmentStore;
  runtime: RuntimeManager;
  registry: RuntimeRegistry;
  lease?: EnvLeaseManager;
};

/** E4: the failover gap. Clients retry; the gateway itself never does. */
function failoverGap(res: Response, environmentId: string, detail: string) {
  res.setHeader('Retry-After', '2');
  res.status(503).json({
    error: 'Environment is failing over to another instance; retry shortly',
    reason: 'failover_in_progress',
    detail,
    gatewayPath: `/m/${environmentId}`
  });
}

/**
 * A2: where should a request for this environment go?
 * - this instance owns it: the local mock;
 * - shared Redis authority: any healthy local mock, else any registered peer;
 * - a live lease elsewhere: the owner's registered address (non-owner proxy);
 * - desired but no live owner (or the registry lags the lease): failover gap.
 */
export async function resolveOwner(
  environmentId: string,
  env: EnvironmentDefinition,
  deps: GatewayDeps
): Promise<
  | { kind: 'local'; host: string; port: number }
  | { kind: 'remote'; host: string; port: number; apiBase?: string }
  | { kind: 'gap'; detail: string }
  | { kind: 'none' }
> {
  const local = deps.runtime.status(environmentId, env);
  if (local.running) {
    if (deps.runtime.isLocalOwner(environmentId)) {
      // Use the running instance port (may be remapped under shared authority).
      return { kind: 'local', host: '127.0.0.1', port: local.port };
    }
    return { kind: 'gap', detail: 'lease_lost' };
  }

  // Multipod Redis authority: serve via any registered healthy peer; fail closed
  // when Redis cannot be reached (stateful transitions need the authority).
  if (deps.runtime.usesSharedAuthority) {
    const lease = deps.lease;
    if (lease?.enabled && !lease.redisReady()) {
      return { kind: 'gap', detail: 'redis_unavailable' };
    }
    try {
      const members = await deps.registry.resolveAll(environmentId);
      const peer = members.find((m) => m.podId !== deps.registry.podId) ?? members[0];
      if (peer) {
        return { kind: 'remote', host: peer.host, port: peer.port, apiBase: peer.apiBase };
      }
      if (await deps.registry.isDesired(environmentId)) {
        return { kind: 'gap', detail: 'no_live_owner' };
      }
      return { kind: 'none' };
    } catch (err) {
      log.warn('gateway.owner_lookup_failed', {
        environmentId,
        error: err instanceof Error ? err.message : String(err)
      });
      return { kind: 'gap', detail: 'redis_unavailable' };
    }
  }

  const lease = deps.lease;
  // N-2: an instance cut off from Redis cannot tell who owns the environment.
  // Answer the failover gap (503 + Retry-After), never a 500 from ioredis.
  if (lease?.enabled && !lease.redisReady()) return { kind: 'gap', detail: 'redis_unavailable' };
  try {
    if (lease?.enabled) {
      const holder = await lease.holder(environmentId);
      const reg = await deps.registry.resolve(environmentId);
      if (holder) {
        if (reg && reg.instanceId === holder.instanceId) {
          return { kind: 'remote', host: reg.host, port: reg.port, apiBase: reg.apiBase };
        }
        return { kind: 'gap', detail: 'owner_registering' };
      }
      if (await deps.registry.isDesired(environmentId)) {
        return { kind: 'gap', detail: 'no_live_owner' };
      }
      return { kind: 'none' };
    }
    const reg = await deps.registry.resolve(environmentId);
    if (!reg) return { kind: 'none' };
    return { kind: 'remote', host: reg.host, port: reg.port, apiBase: reg.apiBase };
  } catch (err) {
    log.warn('gateway.owner_lookup_failed', {
      environmentId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { kind: 'gap', detail: 'redis_unavailable' };
  }
}

/**
 * GW-1: mount BEFORE any body parser so the request stream is still unread
 * and is piped byte-for-byte to the mock.
 */
export function mountMockGateway(app: Express, deps: GatewayDeps) {
  app.use('/m/:environmentId', async (req, res, next) => {
    try {
      await proxyMock(req, res, deps);
    } catch (err) {
      next(err);
    }
  });
}

/** Gateway listing (mounted after auth, filtered by the caller's scope). */
export function mountGatewayAdminRoutes(
  app: Express,
  deps: GatewayDeps,
  filter: (req: Request, envs: EnvironmentDefinition[]) => EnvironmentDefinition[] | Promise<EnvironmentDefinition[]>
) {
  app.get('/api/gateway/routes', policy({}), async (req, res) => {
    const envs = await filter(req, deps.store.list());
    const routes = envs.map((env) => {
      const st = deps.runtime.status(env.id, env);
      return {
        environmentId: env.id,
        name: env.name,
        pathPrefix: `/m/${env.id}`,
        running: st.running,
        upstream: st.baseUrl,
        port: env.port
      };
    });
    res.json({ routes, gatewayPrefix: '/m/:environmentId' });
  });
}

/**
 * /m is the public data plane, so an id that does not exist and an
 * environment whose mock is stopped answer exactly the same: nobody can use
 * the gateway to find out which ids exist.
 */
export function mockNotFound(res: Response) {
  res.status(404).json({
    error: 'Mock not found',
    reason: 'mock_not_found',
    hint: 'No running mock answers at this id. Check the id, or start the environment in Studio.'
  });
}

async function proxyMock(
  req: Request,
  res: Response,
  deps: GatewayDeps
) {
  const environmentId = param(req.params.environmentId, 'environmentId');
  const env = deps.store.get(environmentId);
  if (!env) {
    mockNotFound(res);
    return;
  }

  const target = await resolveOwner(environmentId, env, deps);
  if (target.kind === 'gap') {
    failoverGap(res, environmentId, target.detail);
    return;
  }
  if (target.kind === 'none') {
    mockNotFound(res);
    return;
  }
  const upstreamHost = target.host;
  const upstreamPort = target.port;
  const remote = target.kind === 'remote';

  const prefix = `/m/${environmentId}`;
  let targetPath = req.originalUrl.slice(prefix.length) || '/';
  if (!targetPath.startsWith('/')) targetPath = `/${targetPath}`;
  // Preserve env endpointPrefix if set
  if (env.endpointPrefix && !targetPath.startsWith(env.endpointPrefix)) {
    // client already talks as if at mock root; MockServer expects prefix itself
  }

  // RF-6: strip hop-by-hop headers; keep content-length/transfer-encoding
  // because the raw body stream is piped through unchanged (GW-1).
  const connectionListed = String(req.headers.connection ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  const drop = new Set([
    'connection',
    'keep-alive',
    'te',
    'trailer',
    'upgrade',
    'proxy-authorization',
    'proxy-authenticate',
    'proxy-connection',
    ...connectionListed.filter((t) => t !== 'content-length' && t !== 'transfer-encoding')
  ]);
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v != null && !drop.has(k.toLowerCase())) headers[k] = v;
  }
  headers.host = `${upstreamHost}:${upstreamPort}`;

  await new Promise<void>((resolve) => {
    const proxyReq = http.request(
      {
        hostname: upstreamHost,
        port: upstreamPort,
        path: targetPath,
        method: req.method,
        headers
      },
      (proxyRes) => {
        const out: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          const key = k.toLowerCase();
          if (v == null || key === 'connection' || key === 'keep-alive') continue;
          out[k] = v;
        }
        res.writeHead(proxyRes.statusCode || 502, out);
        // SE-8: stream through unbuffered (SSE included); pipe forwards each
        // chunk as it arrives and applies backpressure both ways.
        res.socket?.setNoDelay(true);
        if (String(proxyRes.headers['content-type'] ?? '').startsWith('text/event-stream')) {
          res.flushHeaders();
          res.socket?.setTimeout(0);
        }
        proxyRes.pipe(res);
        // an owner that cuts a stream (SE-4 drop) is cut through to the client
        proxyRes.on('close', () => {
          if (!proxyRes.complete) res.destroy();
        });
        proxyRes.on('end', () => resolve());
      }
    );
    proxyReq.on('error', (err) => {
      log.warn('gateway.proxy_error', {
        environmentId,
        error: err.message
      });
      if (!res.headersSent) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        // E4: the owner vanished (died before its lease expired). Report the
        // gap; never retry here, a POST may not be idempotent (EN-43).
        if (remote && ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(code)) {
          failoverGap(res, environmentId, 'owner_unreachable');
        } else {
          // R3-3: the message stays in the log above; only the error code goes out
          res.status(502).json({ error: 'Bad gateway', detail: code || 'proxy_error' });
        }
      }
      resolve();
    });
    // SE-8: a client that leaves an open (SSE) stream closes the upstream
    // request too, so the owner's stream ends and its cap slot frees up.
    res.on('close', () => {
      if (!res.writableFinished) proxyReq.destroy();
      resolve();
    });
    // Always pipe: the gateway runs before body parsers, so the stream is
    // unread and arrives byte-exact (incl. chunked bodies without length).
    req.pipe(proxyReq);
  });
}

