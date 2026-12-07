import type {
  ApiKeyRecord,
  ApiTokenScope,
  AuditEntry,
  AuthRole,
  CallbackDefinition,
  DataBucket,
  EnvironmentDefinition,
  Invitation,
  InviteResult,
  Organization,
  RequestLogEntry,
  ResourceMember,
  RouteDefinition,
  RuntimeStatus,
  ShareResourceType,
  ShareRole,
  Workspace
} from '@mockora/shared';
import { parseRetryAfter, rateLimitRemaining, rateLimitedMessage, reportRateLimit } from './rate-limit';

const API_KEY_STORAGE = 'mockora.apiKey';

export function getStoredApiKey() {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return '';
  return localStorage.getItem(API_KEY_STORAGE) || '';
}

export function setStoredApiKey(key: string) {
  if (typeof window === 'undefined') return;
  if (key) localStorage.setItem(API_KEY_STORAGE, key);
  else localStorage.removeItem(API_KEY_STORAGE);
}

/**
 * U3: a failed API call. `message` is readable text (never raw JSON); the
 * parsed body, status and reason are kept for callers that branch on them.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string | null,
    readonly body: Record<string, unknown> | null
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const ROLE_WORDS: Record<string, string> = { viewer: 'viewer', editor: 'editor', admin: 'admin' };

/** Readable text for an API error body. */
export function readableApiError(status: number, body: Record<string, unknown> | null, fallback: string): string {
  const reason = typeof body?.reason === 'string' ? body.reason : null;
  const needed = typeof body?.needed === 'string' ? ROLE_WORDS[body.needed] : undefined;
  if (status === 403 && (reason === 'forbidden' || reason === null || needed)) {
    return needed
      ? `You don't have permission to do this. It needs ${needed} access to this environment.`
      : typeof body?.error === 'string' && body.error !== 'Forbidden'
        ? body.error
        : "You don't have permission to do this.";
  }
  if (status === 401) return typeof body?.error === 'string' && body.error !== 'Unauthorized' ? body.error : 'Your session has ended. Sign in again.';
  if (typeof body?.error === 'string' && body.error && body.error !== 'Internal Server Error') return body.error;
  if (status >= 500) return 'The server hit an error. Try again, and check the server log if it keeps happening.';
  return fallback;
}

/** Issue 1: Studio calls use the Studio rate-limit budget, not the automation one. */
export const STUDIO_CLIENT_HEADERS = { 'X-Mockora-Client': 'studio' } as const;

function rateLimitedError(seconds: number) {
  return new ApiError(rateLimitedMessage(seconds), 429, 'rate_limited', { reason: 'rate_limited', retryAfter: seconds });
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // honour the server's Retry-After exactly: nothing goes out until it passes
  const waiting = rateLimitRemaining();
  if (waiting > 0) throw rateLimitedError(waiting);
  const apiKey = getStoredApiKey();
  const res = await fetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...STUDIO_CLIENT_HEADERS,
      ...(apiKey
        ? { Authorization: `Bearer ${apiKey}`, 'X-Mockora-Key': apiKey }
        : {}),
      ...(init?.headers ?? {})
    },
    cache: 'no-store'
  });
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 412) {
      let current: EnvironmentDefinition | undefined;
      try {
        current = (JSON.parse(text) as { environment?: EnvironmentDefinition }).environment;
      } catch {
        /* body not JSON */
      }
      throw new VersionConflictError(current);
    }
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
    if (res.status === 429 && (body?.reason === 'rate_limited' || res.headers.get('retry-after'))) {
      const seconds = parseRetryAfter(res.headers.get('retry-after'), body?.retryAfter);
      reportRateLimit(seconds);
      throw rateLimitedError(seconds);
    }
    const fallback = body ? res.statusText || `Request failed (${res.status})` : text.slice(0, 4000) || res.statusText;
    throw new ApiError(readableApiError(res.status, body, fallback), res.status, typeof body?.reason === 'string' ? body.reason : null, body);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export type StoreStats = {
  mode: 'postgres' | 'file';
  runtime: 'desktop' | 'server';
  cacheSize: number;
  redis: boolean;
  postgres: boolean;
};

export function listEnvironments(workspaceId?: string | null) {
  const q = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : '';
  return request<{
    environments: EnvironmentDefinition[];
    statuses: RuntimeStatus[];
    workspaces: Workspace[];
    organizations: Organization[];
    store: StoreStats;
    authRequired?: boolean;
    /** U3: the role the Studio acts with per environment (shares included) */
    roles?: Record<string, AuthRole | null>;
  }>(`/api/environments${q}`);
}

export function listRuntimeStatuses(workspaceId?: string | null) {
  const q = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : '';
  return request<{
    statuses: RuntimeStatus[];
    store: StoreStats;
  }>(`/api/runtime/statuses${q}`);
}

export function getAuthStatus() {
  return request<{
    authRequired: boolean;
    roles: AuthRole[];
    role: AuthRole | null;
    /** UI P0-2: admin when auth isn't enforced, else the caller's role or null. */
    effectiveRole?: AuthRole | null;
    oidc?: { enabled: boolean; issuer: string | null; redirectUri: string | null };
    /** D2: personal API tokens exist only in server mode with auth enforced. */
    tokensEnabled?: boolean;
    /** SH-1: sharing and invitations (server mode with sign-in). */
    sharingEnabled?: boolean;
    /** True when the API is in desktop mode (single-user). */
    desktopMode?: boolean;
    /** Settings → Profile: who is signed in. */
    user?: { sub: string; email: string | null; name: string | null; provider: string } | null;
  }>('/api/auth/status');
}

export function searchRoutes(params: {
  q?: string;
  workspaceId?: string | null;
  method?: string;
}) {
  const sp = new URLSearchParams();
  if (params.q) sp.set('q', params.q);
  if (params.workspaceId) sp.set('workspaceId', params.workspaceId);
  if (params.method) sp.set('method', params.method);
  const q = sp.toString() ? `?${sp}` : '';
  return request<{
    routes: Array<{
      routeId: string;
      environmentId: string;
      workspaceId: string | null;
      method: string;
      path: string;
      name: string;
      enabled: boolean;
      responseCount: number;
      updatedAt: string;
    }>;
    count: number;
  }>(`/api/routes/search${q}`);
}

export function listApiKeys() {
  return request<{ keys: ApiKeyRecord[] }>('/api/auth/keys');
}

export function createApiKey(body: {
  name: string;
  role?: AuthRole;
  organizationId?: string;
  workspaceId?: string;
}) {
  return request<{ key: ApiKeyRecord; secret: string }>('/api/auth/keys', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

export function revokeApiKey(id: string) {
  return request<void>(`/api/auth/keys/${id}`, { method: 'DELETE' });
}

// ---- MCP §8: personal API tokens and the MCP audit log ----

export function listApiTokens() {
  return request<{ tokens: ApiKeyRecord[] }>('/api/auth/tokens');
}

export function createApiToken(body: {
  name: string;
  scopes: ApiTokenScope[];
  workspaceId: string;
  expiresInDays?: number;
}) {
  return request<{ token: ApiKeyRecord; secret: string }>('/api/auth/tokens', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

export function revokeApiToken(id: string) {
  return request<void>(`/api/auth/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listAudit(params: { limit?: number; before?: string; environmentId?: string } = {}) {
  const q = new URLSearchParams();
  if (params.limit) q.set('limit', String(params.limit));
  if (params.before) q.set('before', params.before);
  if (params.environmentId) q.set('environmentId', params.environmentId);
  const qs = q.toString();
  return request<{ entries: AuditEntry[] }>(`/api/audit${qs ? `?${qs}` : ''}`);
}

// ---- SH-1 / SH-2: sharing and invitations ----

export type ShareTarget = { type: ShareResourceType; id: string; environmentId?: string | null };

function shareQuery(t: ShareTarget) {
  const q = new URLSearchParams({ resourceType: t.type, resourceId: t.id });
  if (t.environmentId) q.set('environmentId', t.environmentId);
  return q.toString();
}
const shareBody = (t: ShareTarget) => ({ resourceType: t.type, resourceId: t.id, environmentId: t.environmentId ?? undefined });

export type ShareState = {
  resource: { type: ShareResourceType; id: string; environmentId: string | null; workspaceId: string | null; label: string; path: string };
  role: AuthRole;
  canInvite: boolean;
  canManage: boolean;
  members: ResourceMember[];
  invitations: Invitation[];
  linkAccess: 'members';
};

export function getShares(t: ShareTarget) {
  return request<ShareState>(`/api/shares?${shareQuery(t)}`);
}

export function createInvitations(t: ShareTarget, emails: string[], role: ShareRole) {
  return request<{ invitations: InviteResult[] }>('/api/invitations', {
    method: 'POST',
    body: JSON.stringify({ ...shareBody(t), emails, role })
  });
}

export function listInvitations() {
  // admins get every share too (U10); older servers omit members
  return request<{ invitations: Invitation[]; members?: ResourceMember[] }>('/api/invitations');
}

export function revokeInvitation(id: string) {
  return request<void>(`/api/invitations/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function resendInvitation(id: string) {
  return request<InviteResult>(`/api/invitations/${encodeURIComponent(id)}/resend`, { method: 'POST' });
}

export function acceptInvitation(token: string) {
  return request<{ accepted: boolean; already?: boolean; role: ShareRole; effectiveRole?: string; resource: ShareState['resource'] }>(
    '/api/invitations/accept',
    { method: 'POST', body: JSON.stringify({ token }) }
  );
}

export function setMemberRole(t: ShareTarget, principal: string, role: ShareRole) {
  return request<{ members: ResourceMember[] }>('/api/shares/members', {
    method: 'PATCH',
    body: JSON.stringify({ ...shareBody(t), principal, role })
  });
}

export function removeMember(t: ShareTarget, principal: string) {
  return request<{ members: ResourceMember[] }>('/api/shares/members', {
    method: 'DELETE',
    body: JSON.stringify({ ...shareBody(t), principal })
  });
}

export type EmailSettings = {
  provider: 'log' | 'resend' | 'ses' | 'disabled';
  from: string | null;
  configured: boolean;
  region: string | null;
  configurationSet: string | null;
  sendsEmail: boolean;
  publicUrl: string;
  inviteTtlHours: number;
  sharingEnabled: boolean;
};

export function getEmailSettings() {
  return request<EmailSettings>('/api/settings/email');
}

/**
 * DE-1: a failed create/update as form errors: the API's `field` (when the
 * form has it) gets the message, anything else goes to `_form`.
 */
export function fieldErrorsFrom(err: unknown, fields: string[], fallback = 'Something went wrong'): Record<string, string> {
  const message = errorMessage(err, fallback);
  const field = err instanceof ApiError && typeof err.body?.field === 'string' ? err.body.field : null;
  return field && fields.includes(field) ? { [field]: message } : { _form: message };
}

/** The error message of a failed request (the API answers JSON { error }). */
export function errorMessage(err: unknown, fallback: string) {
  if (err instanceof ApiError) return err.message || fallback;
  if (!(err instanceof Error)) return fallback;
  try {
    const parsed = JSON.parse(err.message) as { error?: unknown };
    if (typeof parsed.error === 'string') return parsed.error;
  } catch {
    /* plain text */
  }
  return err.message || fallback;
}

export function createOrganization(body: { name: string; slug?: string }) {
  return request<Organization>('/api/organizations', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

export function deleteOrganization(id: string) {
  return request<void>(`/api/organizations/${id}`, { method: 'DELETE' });
}

/** Issue 3: one page of a list (opaque cursor; null when there is no next page). */
export type ListPage = { nextCursor: string | null; total: number; limit: number };
export type OrganizationListItem = Organization & { workspaceCount: number };
export type WorkspaceListItem = Workspace & {
  organizationName: string | null;
  environmentCount: number;
  lastActivityAt: string | null;
};

function pageQuery(params: Record<string, string | number | null | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  return q.toString();
}

export function listOrganizationsPage(opts: { q?: string; limit?: number; cursor?: string | null; signal?: AbortSignal } = {}) {
  const query = pageQuery({ q: opts.q ?? '', limit: opts.limit ?? 50, cursor: opts.cursor });
  return request<ListPage & { organizations: OrganizationListItem[] }>(`/api/organizations?${query}`, { signal: opts.signal });
}

export function listWorkspacesPage(
  opts: { organizationId?: string | null; q?: string; sort?: 'name' | 'recent'; limit?: number; cursor?: string | null; signal?: AbortSignal } = {}
) {
  const query = pageQuery({
    organizationId: opts.organizationId,
    q: opts.q ?? '',
    sort: opts.sort ?? 'name',
    limit: opts.limit ?? 50,
    cursor: opts.cursor
  });
  return request<ListPage & { workspaces: WorkspaceListItem[] }>(`/api/workspaces?${query}`, { signal: opts.signal });
}

export function createWorkspace(body: {
  organizationId: string;
  name: string;
  slug?: string;
  department?: string;
}) {
  return request<Workspace>('/api/workspaces', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

export function deleteWorkspace(id: string) {
  return request<void>(`/api/workspaces/${id}`, { method: 'DELETE' });
}

/** D5: deletes need the version the caller last saw (If-Match). */
export function deleteEnvironment(id: string, version?: number) {
  return request<void>(`/api/environments/${id}`, {
    method: 'DELETE',
    headers: { 'If-Match': version === undefined ? '*' : `"${version}"` }
  });
}

export function createEnvironment(body: Partial<EnvironmentDefinition>) {
  return request<EnvironmentDefinition>('/api/environments', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

/**
 * D-4: what a save did to a running mock. A port/host/TLS/gRPC change
 * restarts the listener, which starts a new replay session (epoch).
 */
export type RuntimeApplyInfo = {
  running: boolean;
  restarted: boolean;
  sessionReset: boolean;
  reason?: 'listen_config_changed' | 'traffic_mode_changed' | 'session_reset';
  previousEpoch?: string | null;
  sessionEpoch?: string | null;
};

/** D-4: user-facing notice for a save that restarted the mock or reset its session. */
export function runtimeApplyNotice(info: RuntimeApplyInfo | undefined) {
  if (!info?.running) return null;
  const epoch = info.sessionEpoch ? ` New X-Mockora-Session: ${info.sessionEpoch}.` : '';
  if (info.restarted) {
    return {
      title: 'Mock restarted',
      description: `Port, host, TLS or gRPC changed, so the listener restarted and a new replay session began (INITIAL state, used occurrences and idempotency cache cleared).${epoch}`
    };
  }
  if (info.sessionReset) {
    return {
      title: 'Replay session reset',
      description: `${info.reason === 'traffic_mode_changed' ? 'Traffic mode changed.' : 'The session was reset.'}${epoch}`
    };
  }
  return null;
}

/** A6: the environment changed since it was loaded (HTTP 412). */
export class VersionConflictError extends Error {
  constructor(readonly current?: EnvironmentDefinition) {
    super('This environment was changed elsewhere. Reloaded the latest version; please redo your change.');
    this.name = 'VersionConflictError';
  }
}

export function getEnvironment(id: string) {
  return request<{ environment: EnvironmentDefinition; status: RuntimeStatus }>(
    `/api/environments/${id}`
  );
}

/**
 * A6 / D-6: PUT with If-Match set to exactly the version the caller edited.
 * Never substitute a newer version seen elsewhere: that would turn a stale
 * edit into a silent overwrite instead of a 412.
 */
export async function updateEnvironment(
  id: string,
  body: Partial<EnvironmentDefinition>,
  version?: number
) {
  const { version: _omit, ...patch } = body;
  return request<{ environment: EnvironmentDefinition; status: RuntimeStatus; runtime?: RuntimeApplyInfo }>(
    `/api/environments/${id}`,
    { method: 'PUT', body: JSON.stringify(patch), headers: ifMatchHeader(version) }
  );
}

/** D-3 / A6: reorder with If-Match = the workspace's envOrderVersion (412 when stale). */
export function reorderEnvironments(
  workspaceId: string,
  orderedIds: string[],
  envOrderVersion?: number
) {
  return request<{ environments: EnvironmentDefinition[]; envOrderVersion: number }>(
    `/api/workspaces/${workspaceId}/environments/reorder`,
    {
      method: 'PUT',
      body: JSON.stringify({ orderedIds }),
      headers: ifMatchHeader(envOrderVersion ?? 1)
    }
  );
}

export function startEnvironment(id: string) {
  return request<RuntimeStatus>(`/api/environments/${id}/start`, { method: 'POST' });
}

export function stopEnvironment(id: string) {
  return request<{ stopped: boolean; status: RuntimeStatus | null }>(
    `/api/environments/${id}/stop`,
    { method: 'POST' }
  );
}

export function getLogs(id: string) {
  return request<{ logs: RequestLogEntry[] }>(`/api/environments/${id}/logs`);
}

export function clearLogs(id: string) {
  return request<void>(`/api/environments/${id}/logs`, { method: 'DELETE' });
}

export function autoMockFromLog(environmentId: string, logId: string) {
  return request<{ environment: EnvironmentDefinition; route: RouteDefinition }>(
    `/api/environments/${environmentId}/logs/${logId}/mock`,
    { method: 'POST' }
  );
}

/** A6 / D-1: the If-Match value for the environment version being edited. */
export function ifMatchHeader(version: number | undefined): Record<string, string> {
  return typeof version === 'number' && version > 0 ? { 'If-Match': `"${version}"` } : {};
}

/** Versioned sub-resource write (route, data, callbacks): 412 → VersionConflictError. */
function versionedEnvWrite(path: string, init: RequestInit, version: number | undefined) {
  return request<EnvironmentDefinition>(path, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), ...ifMatchHeader(version) }
  });
}

export function upsertRoute(
  environmentId: string,
  route: RouteDefinition,
  isNew: boolean,
  version?: number
) {
  if (isNew) {
    return versionedEnvWrite(
      `/api/environments/${environmentId}/routes`,
      { method: 'POST', body: JSON.stringify(route) },
      version
    );
  }
  return versionedEnvWrite(
    `/api/environments/${environmentId}/routes/${route.id}`,
    { method: 'PUT', body: JSON.stringify(route) },
    version
  );
}

export function deleteRoute(environmentId: string, routeId: string, version?: number) {
  return versionedEnvWrite(
    `/api/environments/${environmentId}/routes/${routeId}`,
    { method: 'DELETE' },
    version
  );
}

export function saveData(environmentId: string, data: DataBucket[], version?: number) {
  return versionedEnvWrite(
    `/api/environments/${environmentId}/data`,
    { method: 'PUT', body: JSON.stringify(data) },
    version
  );
}

export function saveCallbacks(
  environmentId: string,
  callbacks: CallbackDefinition[],
  version?: number
) {
  return versionedEnvWrite(
    `/api/environments/${environmentId}/callbacks`,
    { method: 'PUT', body: JSON.stringify(callbacks) },
    version
  );
}

export type CassetteView = {
  cassette: import('@mockora/shared').CassetteDocument;
  stats: { entries: number; bytes: number };
  limits: { maxEntries: number; maxCassetteBytes: number; maxBodyBytes: number };
  trafficMode: import('@mockora/shared').TrafficMode;
  cassetteMatchMode: import('@mockora/shared').CassetteMatchMode;
  cassetteTargetBaseUrl: string;
  session: { epoch: string } | null;
};

export function getCassette(environmentId: string) {
  return request<CassetteView>(`/api/environments/${environmentId}/cassette`);
}

/** Upload/import a full cassette (replaces it; resets the replay session). */
export function putCassette(
  environmentId: string,
  cassette: import('@mockora/shared').CassetteDocument
) {
  return request<CassetteView>(`/api/environments/${environmentId}/cassette`, {
    method: 'PUT',
    body: JSON.stringify({ cassette })
  });
}

/** Clear the cassette (resets the replay session). */
export function clearCassette(environmentId: string) {
  return request<CassetteView>(`/api/environments/${environmentId}/cassette`, {
    method: 'DELETE'
  });
}

export function resetCassetteSession(environmentId: string) {
  return request<{ ok: boolean; session: { epoch: string } | null }>(
    `/api/environments/${environmentId}/cassette/reset-session`,
    { method: 'POST' }
  );
}

/** SQ-6: sequence positions and scenario states of the running mock. */
export type ScenarioView = {
  running?: boolean;
  sessionEpoch?: string;
  scenarios: Record<string, string>;
  routes: {
    routeId: string;
    responseMode: import('@mockora/shared').RouteResponseMode;
    position: number;
    scenarios: { name: string; state: string }[];
  }[];
};

export function getScenarios(environmentId: string) {
  return request<ScenarioView>(`/api/environments/${environmentId}/scenarios`);
}

/** SQ-5: reset one scenario, or every scenario and sequence position. */
export function resetScenarios(environmentId: string, name?: string) {
  return request<ScenarioView & { ok: boolean }>(
    `/api/environments/${environmentId}/scenarios/reset`,
    { method: 'POST', body: JSON.stringify(name ? { name } : {}) }
  );
}

/** A4: rotate the environment token used for RECORD/REPLAY in server mode (shown once). */
export function rotateEnvToken(environmentId: string) {
  return request<{ token: string; tokenPrefix: string; createdAt: string; header: string }>(
    `/api/environments/${environmentId}/token/rotate`,
    { method: 'POST' }
  );
}

/** OpenAPI import counts (M3: returned in the JSON body). */
export interface OpenApiImportSummary {
  spec: string;
  routes: number;
  responses: number;
  fromExample: number;
  fromSchema: number;
  empty: number;
  placeholders: string[];
  requestSamples: number;
  /** U1: matching routes left alone, or refreshed when replace was asked. */
  skipped?: string[];
  replaced?: string[];
}

export function importOpenApi(environmentId: string, source: string, replace = false) {
  return request<{ environment: EnvironmentDefinition; summary: OpenApiImportSummary }>(
    `/api/environments/${environmentId}/import/openapi`,
    { method: 'POST', body: JSON.stringify({ source, ...(replace ? { replace: true } : {}) }) }
  );
}

export function gatewayPath(environmentId: string) {
  return `/m/${environmentId}`;
}

/** Subscribe to control-plane SSE; returns unsubscribe */
export const STUDIO_EVENT_TYPES = [
  'environment.changed',
  'environment.deleted',
  'runtime.status',
  'log.entry',
  'log.cleared',
  'heartbeat'
] as const;

export type SseMessage = { event: string; data: string };

/**
 * Incremental text/event-stream parser: feed it chunks, get whole messages.
 * Handles CRLF/LF, multi-line data and comments; buffers partial events.
 */
export function createSseParser() {
  let buffer = '';
  return (chunk: string): SseMessage[] => {
    buffer += chunk.replace(/\r\n?/g, '\n');
    const out: SseMessage[] = [];
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length) out.push({ event, data: data.join('\n') });
    }
    return out;
  };
}

/**
 * Studio live events. UI P0-1: the API key goes in the Authorization header
 * (fetch stream), never in the URL, so it can't leak into proxy logs or
 * history. Reconnects with backoff (1 s doubling to 15 s) until closed.
 */
export function subscribeStudioEvents(
  onEvent: (type: string, data: unknown) => void,
  opts: { retryBaseMs?: number; retryMaxMs?: number } = {}
) {
  const base = opts.retryBaseMs ?? 1000;
  const max = opts.retryMaxMs ?? 15_000;
  const wanted = new Set<string>(STUDIO_EVENT_TYPES);
  let closed = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = base;

  const dispatch = (msg: SseMessage) => {
    if (!wanted.has(msg.event)) return;
    try {
      onEvent(msg.event, JSON.parse(msg.data));
    } catch {
      onEvent(msg.event, msg.data);
    }
  };

  const schedule = () => {
    if (closed) return;
    timer = setTimeout(connect, delay);
    delay = Math.min(delay * 2, max);
  };

  async function connect() {
    if (closed) return;
    controller = new AbortController();
    const key = getStoredApiKey();
    try {
      const res = await fetch('/api/events', {
        headers: {
          Accept: 'text/event-stream',
          ...STUDIO_CLIENT_HEADERS,
          ...(key ? { Authorization: `Bearer ${key}` } : {})
        },
        cache: 'no-store',
        signal: controller.signal
      });
      if (!res.ok || !res.body) {
        schedule();
        return;
      }
      delay = base;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parse = createSseParser();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const msg of parse(decoder.decode(value, { stream: true }))) dispatch(msg);
      }
    } catch {
      /* network error or aborted */
    }
    schedule();
  }

  void connect();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    controller?.abort();
  };
}

/**
 * UI P0-2: the role the Studio acts with. Uses the server's effectiveRole
 * (admin only when nothing enforces auth); an unknown role is never admin.
 */
export function effectiveAuthRole(status: {
  role?: AuthRole | null;
  effectiveRole?: AuthRole | null;
}): AuthRole | null {
  return status.effectiveRole ?? status.role ?? null;
}

/** The machine-readable `reason` of a failed request, when the API sent one. */
export function errorReason(err: unknown): string | null {
  if (err instanceof ApiError) return err.reason;
  if (!(err instanceof Error)) return null;
  try {
    const parsed = JSON.parse(err.message) as { reason?: unknown };
    return typeof parsed.reason === 'string' ? parsed.reason : null;
  } catch {
    return null;
  }
}
