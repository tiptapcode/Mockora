import type { EnvironmentDefinition, Organization, ResourceMember, Workspace } from '@mockora/shared';
import type { AuthedRequest } from './middleware.js';

/**
 * F1: what a share-only session may see. A session whose instance role is the
 * lowest one (viewer), that no admin assigned, and that holds memberships is
 * limited to the environments, workspaces and organizations those memberships
 * reach. Instance admins and editors, admin-assigned viewers, viewers without
 * any share, and API keys (which have their own org / workspace scope) are not
 * limited by this.
 */
export type ShareScope = {
  /** Environments reached by an environment or folder membership. */
  envIds: ReadonlySet<string>;
  /** Workspaces shared as a whole: every environment in them is reachable. */
  sharedWorkspaceIds: ReadonlySet<string>;
  /** Workspaces that hold something reachable (shared, or containing a shared environment). */
  visibleWorkspaceIds: ReadonlySet<string>;
};

export function buildShareScope(
  members: Pick<ResourceMember, 'resourceType' | 'resourceId' | 'environmentId'>[],
  environments: Pick<EnvironmentDefinition, 'id' | 'workspaceId'>[]
): ShareScope {
  const envIds = new Set<string>();
  const sharedWorkspaceIds = new Set<string>();
  for (const m of members) {
    if (m.resourceType === 'environment') envIds.add(m.resourceId);
    else if (m.resourceType === 'folder' && m.environmentId) envIds.add(m.environmentId);
    else if (m.resourceType === 'workspace') sharedWorkspaceIds.add(m.resourceId);
  }
  const visibleWorkspaceIds = new Set(sharedWorkspaceIds);
  for (const env of environments) {
    if (envIds.has(env.id) && env.workspaceId) visibleWorkspaceIds.add(env.workspaceId);
  }
  return { envIds, sharedWorkspaceIds, visibleWorkspaceIds };
}

export function shareAllowsEnvironment(
  scope: ShareScope,
  env: Pick<EnvironmentDefinition, 'id' | 'workspaceId'>
): boolean {
  return scope.envIds.has(env.id) || Boolean(env.workspaceId && scope.sharedWorkspaceIds.has(env.workspaceId));
}

export type ShareResourceKind = 'environment' | 'workspace' | 'organization';

/** What tells a hidden resource from a visible one. */
export type ScopeLookup = { getEnv: (id: string) => EnvironmentDefinition | null | undefined; workspaces: () => Workspace[] };

/**
 * Whether a share-only scope cannot see this resource. A resource that does
 * not exist counts as hidden, so the answer for a missing id and for a hidden
 * one is the same (the caller answers both with the same 404).
 */
export function scopeHides(
  scope: ShareScope,
  kind: ShareResourceKind,
  id: string,
  lookup: ScopeLookup
): boolean {
  if (kind === 'environment') {
    const env = lookup.getEnv(id);
    return !env || !shareAllowsEnvironment(scope, env);
  }
  if (kind === 'workspace') {
    return !scope.visibleWorkspaceIds.has(id) || !lookup.workspaces().some((w) => w.id === id);
  }
  return !lookup.workspaces().some((w) => w.organizationId === id && scope.visibleWorkspaceIds.has(w.id));
}

/**
 * The same question for a request: true when the caller is a share-only
 * session and the resource is outside what its shares reach. Everyone else
 * (instance roles, keys) is never hidden from here: keys have their own
 * organization / workspace scope.
 */
export function hiddenFromShareOnly(
  req: AuthedRequest,
  kind: ShareResourceKind,
  id: string,
  lookup: ScopeLookup
): boolean {
  const scope = scopeOf(req);
  return scope ? scopeHides(scope, kind, id, lookup) : false;
}

function scopeOf(req: AuthedRequest): ShareScope | null {
  if (req.shareScope === undefined && req.session?.role === 'viewer') {
    // fail loud, never open: a list handler must resolve the scope first
    throw new Error('share scope not resolved for this request');
  }
  return req.shareScope ?? null;
}

/**
 * API keys may be scoped to an organization and/or workspace.
 * Unscoped keys (and sessions) see everything their role allows.
 */
export function keyAllowsWorkspace(
  req: AuthedRequest,
  workspace: Workspace | null | undefined
): boolean {
  const key = req.apiKey;
  if (!key) return true;
  if (!workspace) return !key.workspaceId && !key.organizationId;
  if (key.workspaceId && key.workspaceId !== workspace.id) return false;
  if (key.organizationId && key.organizationId !== workspace.organizationId) {
    return false;
  }
  return true;
}

export function keyAllowsEnvironment(
  req: AuthedRequest,
  env: EnvironmentDefinition,
  workspaces: Workspace[]
): boolean {
  const key = req.apiKey;
  if (!key) return true;
  if (key.workspaceId && env.workspaceId !== key.workspaceId) return false;
  if (key.organizationId) {
    const ws = workspaces.find((w) => w.id === env.workspaceId);
    if (!ws || ws.organizationId !== key.organizationId) return false;
  }
  return true;
}

export function filterOrganizations(
  req: AuthedRequest,
  organizations: Organization[],
  workspaces: Workspace[]
): Organization[] {
  const scope = scopeOf(req);
  if (scope) {
    const orgIds = new Set(workspaces.filter((w) => scope.visibleWorkspaceIds.has(w.id)).map((w) => w.organizationId));
    return organizations.filter((o) => orgIds.has(o.id));
  }
  const key = req.apiKey;
  if (!key?.organizationId && !key?.workspaceId) return organizations;
  if (key.organizationId) {
    return organizations.filter((o) => o.id === key.organizationId);
  }
  const ws = workspaces.find((w) => w.id === key.workspaceId);
  if (!ws) return [];
  return organizations.filter((o) => o.id === ws.organizationId);
}

export function filterWorkspaces(
  req: AuthedRequest,
  workspaces: Workspace[]
): Workspace[] {
  const scope = scopeOf(req);
  if (scope) return workspaces.filter((w) => scope.visibleWorkspaceIds.has(w.id));
  const key = req.apiKey;
  if (!key?.organizationId && !key?.workspaceId) return workspaces;
  return workspaces.filter((w) => keyAllowsWorkspace(req, w));
}

export function filterEnvironments(
  req: AuthedRequest,
  environments: EnvironmentDefinition[],
  workspaces: Workspace[]
): EnvironmentDefinition[] {
  const scope = scopeOf(req);
  if (scope) return environments.filter((e) => shareAllowsEnvironment(scope, e));
  const key = req.apiKey;
  if (!key?.organizationId && !key?.workspaceId) return environments;
  return environments.filter((e) => keyAllowsEnvironment(req, e, workspaces));
}

export function forbidScoped(
  req: AuthedRequest,
  res: { status(code: number): { json(body: unknown): void } },
  allowed: boolean
): boolean {
  if (allowed) return false;
  res.status(403).json({
    error: 'Forbidden',
    hint: 'API key is scoped to a different organization or workspace'
  });
  return true;
}
