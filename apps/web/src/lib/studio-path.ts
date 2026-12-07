export type StudioTab =
  | 'route'
  | 'graphql'
  | 'soap'
  | 'grpc'
  | 'data'
  | 'callbacks'
  | 'settings'
  | 'import';

/** ST-1: sections of the app Settings view (gear in the chrome). */
export type SettingsSection = 'profile' | 'api-keys' | 'members' | 'email' | 'audit';

export const SETTINGS_SECTIONS: readonly SettingsSection[] = ['profile', 'api-keys', 'members', 'email', 'audit'];

/** Old environment tabs that now live in Settings (their deep links keep working). */
const LEGACY_SETTINGS_TABS: Record<string, SettingsSection> = {
  keys: 'api-keys',
  tokens: 'api-keys',
  audit: 'audit'
};

export type StudioLocation = {
  workspaceId: string | null;
  envId: string | null;
  routeId: string | null;
  /** SH-4: a folder deep link (/f/:folderId); only with an environment and no route. */
  folderId: string | null;
  tab: StudioTab;
  /** ST-1: the Settings view is open at this section. */
  settings: SettingsSection | null;
};

const TABS = new Set<StudioTab>([
  'route',
  'graphql',
  'soap',
  'grpc',
  'data',
  'callbacks',
  'settings',
  'import'
]);

export function isStudioTab(value: string | null | undefined): value is StudioTab {
  return Boolean(value && TABS.has(value as StudioTab));
}

export function isSettingsSection(value: string | null | undefined): value is SettingsSection {
  return Boolean(value && SETTINGS_SECTIONS.includes(value as SettingsSection));
}

/**
 * Parse shareable studio paths:
 * - /w/:workspaceId
 * - /w/:workspaceId/e/:envId
 * - /w/:workspaceId/e/:envId/r/:routeId
 * - /e/:envId
 * - /e/:envId/r/:routeId
 * - /w/:workspaceId/e/:envId/f/:folderId (and /e/:envId/f/:folderId)
 * Optional `?tab=` and `?settings=<section>`. The old `?tab=keys|tokens|audit`
 * open the matching Settings section.
 */
export function parseStudioPath(
  pathname: string,
  search = ''
): StudioLocation {
  const parts = pathname.split('/').filter(Boolean);
  let workspaceId: string | null = null;
  let envId: string | null = null;
  let routeId: string | null = null;
  let folderId: string | null = null;

  for (let i = 0; i < parts.length; i++) {
    const key = parts[i];
    const val = parts[i + 1];
    if (!val) break;
    if (key === 'w') {
      workspaceId = decodeURIComponent(val);
      i++;
    } else if (key === 'e') {
      envId = decodeURIComponent(val);
      i++;
    } else if (key === 'r') {
      routeId = decodeURIComponent(val);
      i++;
    } else if (key === 'f') {
      folderId = decodeURIComponent(val);
      i++;
    }
  }

  const sp = new URLSearchParams(
    search.startsWith('?') ? search.slice(1) : search
  );
  const tabRaw = sp.get('tab');
  const tab: StudioTab = isStudioTab(tabRaw) ? tabRaw : 'route';
  const settingsRaw = sp.get('settings');
  const settings: SettingsSection | null = isSettingsSection(settingsRaw)
    ? settingsRaw
    : tabRaw && LEGACY_SETTINGS_TABS[tabRaw]
      ? LEGACY_SETTINGS_TABS[tabRaw]!
      : null;

  return {
    workspaceId,
    envId,
    routeId,
    folderId: envId && !routeId ? folderId : null,
    tab,
    settings
  };
}

/**
 * U2: where /studio?… lands (the OIDC callback and old links): the same
 * query on /, with an old ?tab=keys|tokens|audit turned into ?settings=….
 */
export function studioRedirectTarget(params: Record<string, string | string[] | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'string') q.set(k, v);
    else if (Array.isArray(v) && v[0]) q.set(k, v[0]);
  }
  const tab = q.get('tab');
  if (tab && LEGACY_SETTINGS_TABS[tab]) {
    q.delete('tab');
    if (!q.get('settings')) q.set('settings', LEGACY_SETTINGS_TABS[tab]!);
  }
  const qs = q.toString();
  return qs ? `/?${qs}` : '/';
}

/** Build a shareable studio path from selection. */
export function buildStudioPath(loc: Partial<StudioLocation>): string {
  const segments: string[] = [];
  if (loc.workspaceId) {
    segments.push('w', encodeURIComponent(loc.workspaceId));
  }
  if (loc.envId) {
    segments.push('e', encodeURIComponent(loc.envId));
    if (loc.routeId) {
      segments.push('r', encodeURIComponent(loc.routeId));
    } else if (loc.folderId) {
      segments.push('f', encodeURIComponent(loc.folderId));
    }
  }
  const path = segments.length ? `/${segments.join('/')}` : '/';
  const q = new URLSearchParams();
  if (loc.tab && loc.tab !== 'route') q.set('tab', loc.tab);
  if (loc.settings) q.set('settings', loc.settings);
  const qs = q.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * SH-4: the canonical shareable link to a folder (or an environment when
 * folderId is null). Opening it still needs sign-in; a link never grants
 * access by itself.
 */
export function folderLink(origin: string, loc: { workspaceId: string | null; envId: string; folderId: string | null }) {
  return `${origin.replace(/\/+$/, '')}${buildStudioPath({ workspaceId: loc.workspaceId, envId: loc.envId, folderId: loc.folderId })}`;
}

/** Bare `/` (and unknown paths without w/e) — chooser, not an auto-opened studio. */
export function isStudioHomePath(pathname: string) {
  const loc = parseStudioPath(pathname);
  return !loc.workspaceId && !loc.envId;
}
