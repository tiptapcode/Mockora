import { writeFileSync } from 'node:fs';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { ApiTokenScope, AuthRole, EnvironmentDefinition } from '@mockora/shared';
import { log } from '../ops/logger.js';
import { roleAtLeast } from './api-keys.js';
import type { AuditLog } from './audit.js';
import type { AuthedRequest } from './middleware.js';
import { scopeHides, type ScopeLookup, type ShareResourceKind, type ShareScope } from './scope.js';
import type { TokenWriteLimiter } from './token-guard.js';

/**
 * N1 / N2: every /api route declares who may call it when it is registered.
 * The guard reads the policy of the route Express actually matched, never
 * req.path, so a path variant cannot pick a weaker rule.
 */
export type RoutePolicy = {
  /**
   * No credential needed. `true` still rejects a presented credential that
   * fails (D1); `'ignore-credentials'` does not look at it (health, metrics).
   */
  public?: boolean | 'ignore-credentials';
  /** Minimum role when roles are enforced. */
  role?: AuthRole;
  /**
   * §4.5 / D9: sessions and the bootstrap admin key only. Scoped tokens get
   * 403 forbidden_scope, issued mkr_ keys 403 legacy_key_not_allowed.
   */
  sessionOnly?: boolean;
  /** §4.5: not reachable with a scoped token at all. */
  tokens?: false;
  /** Scopes a scoped token needs. Default: read for GET/HEAD, write otherwise. */
  scopes?: ApiTokenScope[];
  /** Extra scopes that depend on the body and the stored environment. */
  refine?: (body: Record<string, unknown>, current: EnvironmentDefinition | null) => ApiTokenScope[];
  /** Counts as a write for S-5 audit and S-7 limit. Default: not GET/HEAD. */
  write?: boolean;
  /** R3-2: a token call counts against the shared S-7 limiter even when it is a read. */
  limited?: boolean;
  /**
   * SH-3: a share (folder, environment or workspace member) may raise a
   * signed-in person to this route's role. Allowlist: routes without it are
   * never raised. A function can refuse by body (e.g. wholesale replaces).
   * Traffic-scope, destructive, admin, session-only and token-less routes
   * are refused even when marked.
   */
  share?: true | ((body: Record<string, unknown>, current: EnvironmentDefinition | null) => boolean);
};

const POLICY = Symbol('mockora.routePolicy');
type PolicyHandler = RequestHandler & { [POLICY]: RoutePolicy };

/**
 * Declare a route's policy as its first handler. On its own (without
 * installRoutePolicies) it fails closed.
 */
export function policy(p: RoutePolicy): RequestHandler {
  const h = ((_req: Request, _res: Response, next: NextFunction) =>
    next(new Error('route policy guard not installed'))) as PolicyHandler;
  h[POLICY] = Object.freeze({ ...p });
  return h;
}

function policyOf(h: unknown): RoutePolicy | null {
  return typeof h === 'function' && POLICY in h ? (h as PolicyHandler)[POLICY] : null;
}

const isRead = (method: string) => method === 'GET' || method === 'HEAD';

/** Base token scopes of a route (before `refine`). */
export function baseScopes(method: string, p: RoutePolicy): ApiTokenScope[] {
  return p.scopes ?? [isRead(method) ? 'read' : 'write'];
}

// ---- path canonicalisation (N1 / N2) ----

function decodeOnce(seg: string): string | null {
  try {
    return decodeURIComponent(seg);
  } catch {
    return null;
  }
}

/** Raw path segments with ;params stripped and empty / `.` segments dropped. */
function rawSegments(rawPath: string) {
  const out: { raw: string; decoded: string | null }[] = [];
  for (const part of rawPath.split('/')) {
    const raw = part.split(';')[0] ?? '';
    const decoded = decodeOnce(raw);
    if (!raw || decoded === '.') continue;
    out.push({ raw, decoded });
  }
  return out;
}

/**
 * True when the request is for the API: its first path segment, decoded
 * once and lower-cased, is `api`. /m (user mock paths) and the web UI are
 * never touched.
 */
export function isApiPath(rawPath: string) {
  const first = rawSegments(rawPath)[0];
  if (!first?.decoded) return false;
  const d = first.decoded.toLowerCase();
  return d === 'api' || d.startsWith('api/') || d.startsWith('api\\');
}

export type CanonicalResult = { path: string } | { error: string };

/**
 * One canonical form for an API path, used by the router and every guard.
 * Each segment is percent-decoded once; an encoded `/`, `\` or NUL, or a
 * `..` segment, is rejected. Duplicate and trailing slashes, `.` segments
 * and ;params are dropped. Static segments are matched case-insensitively
 * against the registered routes and written in their registered spelling;
 * route-parameter segments (ids, principal names) keep their original bytes.
 */
export function canonicalApiPath(rawPath: string, templates: readonly string[], method?: string, methodOf?: (t: string) => string[]): CanonicalResult {
  const segs = rawSegments(rawPath);
  for (const s of segs) {
    if (s.decoded === null) return { error: 'malformed percent-encoding' };
    if (/[/\\\0]/.test(s.decoded)) return { error: 'encoded slash, backslash or NUL' };
    if (s.decoded === '..') return { error: 'dot-dot segment' };
  }
  const lower = segs.map((s) => (s.decoded as string).toLowerCase());
  const fits = (t: string) => {
    const ts = t.split('/').slice(1);
    return ts.length === lower.length && ts.every((x, i) => x.startsWith(':') || x.toLowerCase() === lower[i]);
  };
  const candidates = templates.filter(fits);
  const match =
    (method && methodOf ? candidates.find((t) => methodOf(t).includes(method)) : undefined) ?? candidates[0];
  if (!match) return { path: `/${lower.map((x) => encodeURIComponent(x)).join('/')}` };
  const ts = match.split('/').slice(1);
  return { path: `/${ts.map((x, i) => (x.startsWith(':') ? segs[i]!.raw : x)).join('/')}` };
}

/**
 * First middleware for /api requests: rewrites req.url to the canonical
 * path (the query string is kept), or answers 400. Routing and every guard
 * after it see only the canonical form.
 */
export function canonicalizeApiPaths(manifest: readonly ManifestEntry[]): RequestHandler {
  let templates: string[] = [];
  let methods = new Map<string, string[]>();
  let seen = -1;
  return (req, res, next) => {
    const q = req.url.indexOf('?');
    const rawPath = q === -1 ? req.url : req.url.slice(0, q);
    if (!isApiPath(rawPath)) return next();
    if (seen !== manifest.length) {
      seen = manifest.length;
      methods = new Map();
      for (const r of manifest) methods.set(r.path, [...(methods.get(r.path) ?? []), r.method]);
      templates = [...methods.keys()];
    }
    const out = canonicalApiPath(rawPath, templates, req.method, (t) => methods.get(t) ?? []);
    if ('error' in out) {
      res.status(400).json({ error: 'Bad request path', reason: 'validation_failed', detail: out.error });
      return;
    }
    if (out.path !== rawPath) req.url = out.path + (q === -1 ? '' : req.url.slice(q));
    next();
  };
}

/** Last /api handler: anything no route matched is 404 JSON. */
export function apiNotFound(req: Request, res: Response, next: NextFunction) {
  if (!isApiPath(req.path)) return next();
  res.status(404).json({ error: 'Not found', reason: 'not_found' });
}

// ---- registration ----

export type ManifestEntry = { method: string; path: string; policy: RoutePolicy | null };

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'all'] as const;

function strictPolicies() {
  return process.env.NODE_ENV === 'test' || process.env.MOCKORA_ROUTE_POLICY_STRICT === '1';
}

/** Deny-by-default for an /api route registered without a policy. */
function unpoliced(method: string, path: string): RequestHandler {
  return (_req, res) => {
    const status = strictPolicies() ? 500 : 403;
    log.error('route_policy.missing', { method, path });
    res.status(status).json({ error: 'This route has no access policy', reason: 'forbidden', route: `${method} ${path}` });
  };
}

/**
 * Wraps app.get/post/... so each /api route runs `guard(policy)` first,
 * evaluated for the route Express matched (the policy is bound to that
 * route, never looked up from req.path). Returns the manifest of registered
 * /api routes, which canonicalizeApiPaths also matches against.
 */
export function installRoutePolicies(
  app: Express,
  guard: (method: string, path: string, p: RoutePolicy) => RequestHandler
): ManifestEntry[] {
  const manifest: ManifestEntry[] = [];
  const target = app as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const m of METHODS) {
    const orig = target[m]!.bind(app);
    target[m] = (...args: unknown[]) => {
      const [path, ...handlers] = args;
      // app.get('setting') reads a setting
      if (m === 'get' && args.length === 1) return orig(...args);
      if (typeof path !== 'string' || !isApiPath(path)) return orig(...args);
      const method = m.toUpperCase();
      const p = policyOf(handlers[0]);
      if (p) handlers.shift();
      manifest.push({ method, path, policy: p });
      if (!p) log.error('route_policy.missing', { method, path });
      return orig(path, p ? guard(method, path, p) : unpoliced(method, path), ...handlers);
    };
  }
  return manifest;
}

/**
 * The resource a route addresses by `:id`, from its registered template:
 * every `/api/environments/:id/...`, `/api/workspaces/:id/...` and
 * `/api/organizations/:id` route. The policy guard hides these from a
 * share-only session before anything else runs. (A route that names its
 * resource another way has to be classified in http-visibility, which fails
 * on any route with a parameter that is neither classified nor listed there.)
 */
export function resourceKindOf(routePath: string): ShareResourceKind | null {
  if (/^\/api\/environments\/:id(\/|$)/.test(routePath)) return 'environment';
  if (/^\/api\/workspaces\/:id(\/|$)/.test(routePath)) return 'workspace';
  if (/^\/api\/organizations\/:id(\/|$)/.test(routePath)) return 'organization';
  return null;
}

/** Tests: MOCKORA_ROUTE_MANIFEST=<file> writes the registered /api routes. */
export function writeManifest(manifest: ManifestEntry[]) {
  const file = process.env.MOCKORA_ROUTE_MANIFEST;
  if (!file) return;
  const rows = manifest.map(({ method, path, policy: p }) => ({
    method,
    path,
    policy: p
      ? {
          public: p.public ?? false,
          role: p.role ?? null,
          sessionOnly: Boolean(p.sessionOnly),
          tokens: p.tokens !== false && !p.sessionOnly,
          scopes: baseScopes(method, p),
          refined: Boolean(p.refine),
          shareRaisable: shareMarked(method, p),
          write: p.write ?? !isRead(method),
          limited: Boolean(p.limited) || (p.write ?? !isRead(method))
        }
      : null
  }));
  writeFileSync(file, JSON.stringify(rows, null, 2), { mode: 0o600 });
}

// ---- evaluation ----

function toolName(req: AuthedRequest): string | null {
  const raw = req.header('x-mockora-tool');
  if (!raw) return null;
  const clean = raw.replace(/[^a-z0-9_.-]/gi, '').slice(0, 64);
  return clean || null;
}

function missingCredentials(res: Response) {
  res.status(401).json({
    error: 'Unauthorized',
    reason: 'unauthorized',
    hint: 'Pass Authorization: Bearer <api-key|session> or sign in via OIDC'
  });
}

/** The policy of the registered route a canonical path and method resolve to. */
export function policyFor(manifest: readonly ManifestEntry[], method: string, path: string): RoutePolicy | null | undefined {
  const segs = path.split('/').slice(1);
  const m = method === 'HEAD' ? 'GET' : method;
  const fits = (t: string) => {
    const ts = t.split('/').slice(1);
    return ts.length === segs.length && ts.every((x, i) => x.startsWith(':') ? Boolean(segs[i]) : x === segs[i]);
  };
  // static routes win over parameter routes registered for the same shape
  const hits = manifest.filter((r) => (r.method === m || r.method === 'ALL') && fits(r.path));
  hits.sort((a, b) => a.path.split(':').length - b.path.split(':').length);
  return hits.length ? hits[0]!.policy : undefined;
}

/**
 * R3-4: authentication runs before body parsing. A request with a bad
 * credential, or none where the matched route needs one, gets the JSON 401
 * before any body byte is read (a chunked or malformed body cannot turn it
 * into a parser 400). Scopes, roles and `refine` still run in the route's
 * guard, which needs the parsed body.
 */
export function authenticateBeforeBody(manifest: readonly ManifestEntry[], authRequired: () => boolean): RequestHandler {
  return (req: AuthedRequest, res, next) => {
    if (!isApiPath(req.path)) return next();
    const p = policyFor(manifest, req.method, req.path);
    if (!p || p.public === 'ignore-credentials') return next();
    if (req.authFailed) return invalidBearer(res);
    if (!p.public && authRequired() && !req.apiKey && !req.session) return missingCredentials(res);
    next();
  };
}

export function invalidBearer(res: Response) {
  res.status(401).json({
    error: 'Invalid, expired or revoked credentials',
    reason: 'unauthorized',
    hint: 'Remove the Authorization header or use a valid key, token or session'
  });
}

const SHARE_NEVER: ApiTokenScope[] = ['traffic', 'destructive'];

/** SH-3: the route is on the share allowlist and its static policy allows a raise. */
export function shareMarked(method: string, p: RoutePolicy): boolean {
  if (!p.share || !p.role || p.role === 'admin' || p.sessionOnly || p.tokens === false || p.public) return false;
  return !baseScopes(method, p).some((s) => SHARE_NEVER.includes(s));
}

/** SH-3: whether a share may raise the caller's role for this route and body. */
function shareCanRaise(req: AuthedRequest, p: RoutePolicy, env: EnvironmentDefinition | null): boolean {
  if (!env || !shareMarked(req.method, p)) return false;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
  if (p.refine && p.refine(body, env).some((s) => SHARE_NEVER.includes(s))) return false;
  if (typeof p.share === 'function' && !p.share(body, env)) return false;
  return true;
}

/**
 * Evaluates a route policy: credentials (D1), auth required (N2), §4.5 /
 * D9 session-only, M3 / M4 token scopes, S-5 audit, S-7 write limit, role.
 */
export function createPolicyGuard(deps: {
  authRequired: () => boolean;
  rolesEnforced: () => boolean;
  getEnv: (id: string) => EnvironmentDefinition | null;
  audit: AuditLog;
  limiter: TokenWriteLimiter;
  /**
   * SH-3: the role a signed-in person was given on this environment by a
   * share (environment, one of its folders, or its workspace). Null when
   * none, or when an admin set their role explicitly.
   */
  memberRole?: (req: AuthedRequest, environmentId: string) => Promise<AuthRole | null>;
  /**
   * F1: the share scope of a share-only session (null for everyone else),
   * resolved once and kept on the request for the handlers and filters.
   */
  shareScope?: (req: AuthedRequest) => Promise<ShareScope | null>;
  /** Looks used to tell a hidden resource from a visible one. */
  lookup?: ScopeLookup;
}) {
  return (method: string, routePath: string, p: RoutePolicy): RequestHandler => {
    const envRoute = routePath.startsWith('/api/environments/:id');
    return async (req: AuthedRequest, res: Response, next: NextFunction) => {
      // the policy belongs to the route Express matched
      if ((req.route as { path?: unknown } | undefined)?.path !== routePath) {
        res.status(403).json({ error: 'Route policy mismatch', reason: 'forbidden' });
        return;
      }
      if (req.authFailed && p.public !== 'ignore-credentials') return invalidBearer(res);
      if (p.public === 'ignore-credentials') return next();

      const key = req.apiKey;
      if (!p.public && deps.authRequired() && !key && !req.session) return missingCredentials(res);

      // F1: a share-only session never learns that a resource it cannot see
      // exists. Missing and hidden answer the same 404, before the role or
      // scope checks below could answer 403 for a hidden one.
      if (deps.shareScope && req.session) {
        const scope = await deps.shareScope(req);
        const kind = resourceKindOf(routePath);
        const id = typeof req.params.id === 'string' ? req.params.id : '';
        if (scope && kind && deps.lookup && scopeHides(scope, kind, id, deps.lookup)) {
          res.status(404).json({ error: 'Not found', reason: 'not_found' });
          return;
        }
      }

      if (p.sessionOnly && req.legacyKey) {
        res.status(403).json({
          error: 'Issued API keys (mkr_) cannot manage keys or principals or read the audit log; sign in or use the admin key',
          reason: 'legacy_key_not_allowed'
        });
        return;
      }

      if (key?.scopes) {
        const envId = envRoute && typeof req.params.id === 'string' ? req.params.id : null;
        const never = p.tokens === false || Boolean(p.sessionOnly);
        const isWrite = p.write ?? !isRead(req.method);
        if (isWrite) {
          res.on('finish', () => {
            const status = res.statusCode;
            void deps.audit.record({
              tokenId: key.id,
              tokenName: key.name,
              actor: key.createdBy ?? null,
              tool: toolName(req),
              method: req.method,
              path: req.path,
              environmentId: envId,
              status,
              result: status < 400 ? 'ok' : status === 403 || status === 429 ? 'denied' : 'error'
            });
          });
        }
        if (never) {
          res.status(403).json({ error: 'This endpoint is not available to API tokens', reason: 'forbidden_scope', needed: null });
          return;
        }
        const needed = new Set(baseScopes(req.method, p));
        if (p.refine) {
          const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
          for (const s of p.refine(body, envId ? deps.getEnv(envId) : null)) needed.add(s);
        }
        const granted = new Set(key.scopes);
        const missing = [...needed].filter((s) => !granted.has(s));
        if (missing.length) {
          res.status(403).json({
            error: `Token lacks the ${missing.join(', ')} scope`,
            reason: 'forbidden_scope',
            needed: [...needed],
            missing
          });
          return;
        }
        if (isWrite || p.limited) {
          let wait: number;
          try {
            wait = await deps.limiter.take(key.id);
          } catch (err) {
            next(err);
            return;
          }
          if (wait) {
            res.setHeader('Retry-After', String(wait));
            res.status(429).json({ error: `Too many requests for this token. Try again in ${wait}s.`, reason: 'rate_limited', retryAfter: wait });
            return;
          }
        }
      }

      if (p.role) {
        let role = req.session?.role || key?.role;
        // SH-3: a share raises a session's role on that environment's
        // editing routes only: never admin, never destructive, never
        // session-only or token-less routes (env tokens, keys)
        if (
          role &&
          !roleAtLeast(role, p.role) &&
          req.session &&
          envRoute &&
          deps.memberRole &&
          typeof req.params.id === 'string' &&
          shareCanRaise(req, p, deps.getEnv(req.params.id))
        ) {
          const shared = await deps.memberRole(req, req.params.id);
          if (shared && roleAtLeast(shared, p.role)) role = shared;
        }
        if (!role) {
          if (deps.rolesEnforced()) {
            res.status(401).json({ error: 'Unauthorized', reason: 'unauthorized' });
            return;
          }
        } else if (!roleAtLeast(role, p.role)) {
          res.status(403).json({ error: 'Forbidden', reason: 'forbidden', needed: p.role });
          return;
        }
      }
      next();
    };
  };
}
