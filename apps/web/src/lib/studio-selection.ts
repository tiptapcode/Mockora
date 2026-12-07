/**
 * What the Studio keeps selected across an organization or workspace switch,
 * and how it starts on a Settings link. Pure, so each rule has a test.
 */

type EnvWithRoutes = { id: string; routes: { id: string }[] };

/** Only ids that exist in the loaded environments: a stale env or route id never reaches the URL. */
export function liveSelection(
  environments: EnvWithRoutes[],
  envId: string | null,
  routeId: string | null
): { envId: string | null; routeId: string | null } {
  const env = envId ? environments.find((e) => e.id === envId) : undefined;
  return {
    envId: env ? env.id : null,
    routeId: env && routeId && env.routes.some((r) => r.id === routeId) ? routeId : null
  };
}

type Boot = { workspaceId: string | null; envId: string | null; settings: string | null };

/**
 * The first load. A Settings link (`?settings=…`, or the old `?tab=keys`) keeps the
 * workspace and organization you were in, so the switcher is not blank there.
 */
export function bootRefreshPlan(boot: Boot, remembered: { workspaceId: string | null }) {
  const keep = Boolean(boot.settings);
  return {
    workspaceId: boot.workspaceId ?? (keep ? remembered.workspaceId : null),
    home: !boot.workspaceId && !boot.envId && !keep
  };
}

/** Whether a refresh shows the home catalog (no organization or workspace selected). */
export function staysHome(
  opts: { home?: boolean; urgent?: boolean },
  where: { workspaceId: string | null; urlWorkspaceId: string | null; urlEnvId: string | null; settings: string | null }
): boolean {
  return Boolean(
    opts.home ||
      (!where.workspaceId && !where.urlWorkspaceId && !where.urlEnvId && !where.settings && !opts.urgent)
  );
}
