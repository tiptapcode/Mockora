'use client';

import {
  createDefaultProtocols,
  createDefaultResponse,
  createDefaultRoute,
  DEFAULT_FORWARD_MUTATE_TEMPLATE,
  DEFAULT_SCRIPT_TEMPLATE,
  validateHandlerScript,
  addOrEnableProtocol,
  compareFoldersByOrder,
  createEmptyCassette,
  createDefaultSseConfig,
  normalizeBodyFormat,
  type RouteResponseMode,
  type SequenceEnd,
  type AuthRole,
  type CassetteDocument,
  type EnvironmentDefinition,
  type HttpMethod,
  type Organization,
  type ProtocolWorkspaceKind,
  type RequestLogEntry,
  type ResponseMode,
  type RouteDefinition,
  type RouteResponse,
  type RuntimeStatus,
  type Workspace,
  routePathProblem
} from '@mockora/shared';
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties
} from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  autoMockFromLog,
  clearLogs,
  createEnvironment,
  createOrganization,
  createWorkspace,
  deleteEnvironment,
  deleteOrganization,
  deleteRoute as apiDeleteRoute,
  deleteWorkspace,
  getAuthStatus,
  effectiveAuthRole,
  getLogs,
  ApiError,
  errorMessage,
  fieldErrorsFrom,
  importOpenApi,
  getStoredApiKey,
  gatewayPath,
  listEnvironments,
  listRuntimeStatuses,
  getCassette,
  putCassette,
  clearCassette,
  rotateEnvToken,
  reorderEnvironments,
  resetCassetteSession,
  getScenarios,
  resetScenarios as apiResetScenarios,
  type ScenarioView,
  saveCallbacks as apiSaveCallbacks,
  saveData as apiSaveData,
  setStoredApiKey,
  startEnvironment,
  stopEnvironment,
  subscribeStudioEvents,
  type StoreStats,
  updateEnvironment as putEnvironment,
  VersionConflictError,
  runtimeApplyNotice,
  upsertRoute as apiUpsertRoute
} from '@/lib/api';
import { isRateLimitedMessage } from '@/lib/rate-limit';
import { SidebarResizer, useSidebarLayout } from './SidebarResizer';
import { Splitter } from './Splitter';
import { useRightPanelWidth } from './usePanelLayout';
import { OrgSwitcher } from './OrgSwitcher';
import { WorkspacesBrowser } from './WorkspacesBrowser';
import { RECENT_ORGS_KEY, RECENT_WORKSPACES_KEY, pushRecent, readRecents, recentWorkspaces } from '@/lib/recents';
import {
  sameEnvs,
  sameLogs,
  sameStatuses,
  sameStore
} from '@/lib/compare';
import { buildCurlCommand, joinUrl, studioOrigin } from '@/lib/curl';
import { envAccess, VIEW_ONLY_NOTE } from '@/lib/env-access';
import { orderFolders, renameFolder, rollbackFolderOrder } from '@/lib/folder-order';
import { settingsPatch } from '@/lib/settings-patch';
import {
  buildStudioPath,
  folderLink,
  isStudioHomePath,
  parseStudioPath,
  type SettingsSection,
  type StudioTab
} from '@/lib/studio-path';
import { bootRefreshPlan, liveSelection, staysHome } from '@/lib/studio-selection';
import { readPendingInvite } from '@/lib/invite-token';
import { useConfirm } from './feedback/ConfirmDialog';
import { usePrompt } from './feedback/PromptDialog';
import { useToast } from './feedback/Toast';
import { SettingsView, type SettingsUser } from './SettingsView';
import { ShareDialog } from './ShareDialog';
import { CodeEditor } from './CodeEditor';
import { ResponseBodyEditor } from './ResponseBodyEditor';
import { FieldLabel, InfoTip } from './ui/InfoTip';
import { HeadersTable } from './HeadersTable';
import { fromServerSummary, importSummaryText, type ImportSummary } from '../lib/openapi-import';
import { EnvSidebar } from './EnvSidebar';
import { LogsPanel } from './LogsPanel';
import { RuleBuilder } from './RuleBuilder';
import { fillTryItPath, pathParams, sampleParamValues } from '@/lib/try-it';
import { TryItPanel } from './TryItPanel';
import { canResetScenarios, ScenarioStatePanel } from './ScenarioStatePanel';
import { CLEAR_CASSETTE_CONFIRM, TrafficPanel } from './TrafficPanel';
import { ProtocolWorkspace } from './ProtocolWorkspace';
import { ThemeAppearance } from './ThemeProvider';
import { Select } from './ui/Select';

const WORKSPACE_KEY = 'mockora.workspaceId';
const ORG_KEY = 'mockora.organizationId';

const METHODS: HttpMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'WS'
];

function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readBootLocation() {
  if (typeof window === 'undefined') {
    return {
      workspaceId: null,
      envId: null,
      routeId: null,
      folderId: null,
      tab: 'route' as StudioTab,
      settings: null as SettingsSection | null
    };
  }
  return parseStudioPath(window.location.pathname, window.location.search);
}

export function StudioApp() {
  const toast = useToast();
  const confirm = useConfirm();
  const promptForm = usePrompt();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Soft history writes don't always update usePathname/useSearchParams —
  // keep local path + search so ?tab=graphql survives replaceState.
  const [softPath, setSoftPath] = useState<string | null>(null);
  const [softSearch, setSoftSearch] = useState<string | null>(null);
  const activePath = softPath ?? pathname;
  const activeSearch =
    softSearch ??
    (searchParams.toString() ? `?${searchParams.toString()}` : '');
  const urlLoc = useMemo(
    () => parseStudioPath(activePath, activeSearch),
    [activePath, activeSearch]
  );
  const skipUrlWriteRef = useRef(false);
  const urlReadyRef = useRef(false);

  useEffect(() => {
    if (softPath && softPath === pathname) setSoftPath(null);
  }, [pathname, softPath]);

  useEffect(() => {
    const next = searchParams.toString() ? `?${searchParams.toString()}` : '';
    if (softSearch !== null && softSearch === next) setSoftSearch(null);
  }, [searchParams, softSearch]);

  useEffect(() => {
    const onPop = () => {
      setSoftPath(window.location.pathname);
      setSoftSearch(window.location.search || '');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const [environments, setEnvironments] = useState<EnvironmentDefinition[]>([]);
  const environmentsRef = useRef(environments);
  environmentsRef.current = environments;
  const [statuses, setStatuses] = useState<RuntimeStatus[]>([]);
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [storeStats, setStoreStats] = useState<StoreStats | null>(null);

  /**
   * A6: every environment PUT carries the version being edited. On 412 the
   * latest server copy replaces the local one (after the caller's own
   * rollback runs) and the error explains what happened.
   */
  async function updateEnvironment(envId: string, patch: Partial<EnvironmentDefinition>) {
    const version = environmentsRef.current.find((e) => e.id === envId)?.version;
    try {
      const result = await putEnvironment(envId, patch, version);
      // D-4: a port/host/TLS/gRPC change restarts the mock = new replay session
      const notice = runtimeApplyNotice(result.runtime);
      if (notice) ok(notice.title, notice.description);
      return result;
    } catch (err) {
      if (err instanceof VersionConflictError && err.current) {
        const latest = err.current;
        setTimeout(() => {
          setEnvironments((prev) => prev.map((e) => (e.id === latest.id ? latest : e)));
        }, 0);
      }
      throw err;
    }
  }
  /**
   * D-1 / A6: route, data and callback saves send the version of the copy
   * being edited as If-Match. On 412 the latest server copy replaces ours.
   */
  async function withEnvVersion<T>(envId: string, run: (version: number | undefined) => Promise<T>) {
    const version = environmentsRef.current.find((e) => e.id === envId)?.version;
    try {
      return await run(version);
    } catch (err) {
      if (err instanceof VersionConflictError && err.current) {
        const latest = err.current;
        setTimeout(() => {
          setEnvironments((prev) => prev.map((e) => (e.id === latest.id ? latest : e)));
        }, 0);
      }
      throw err;
    }
  }
  const upsertRoute = (envId: string, route: RouteDefinition, isNew: boolean) =>
    withEnvVersion(envId, (v) => apiUpsertRoute(envId, route, isNew, v));
  const deleteRoute = (envId: string, routeId: string) =>
    withEnvVersion(envId, (v) => apiDeleteRoute(envId, routeId, v));
  const saveData = (envId: string, data: EnvironmentDefinition['data']) =>
    withEnvVersion(envId, (v) => apiSaveData(envId, data, v));
  const saveCallbacks = (envId: string, callbacks: EnvironmentDefinition['callbacks']) =>
    withEnvVersion(envId, (v) => apiSaveCallbacks(envId, callbacks, v));
  /** First successful bootstrap finished — avoid empty-hero flash after that. */
  const [booted, setBooted] = useState(false);
  /** Org/workspace switch in flight — keep previous tree visible (stale-while-revalidate). */
  const [switching, setSwitching] = useState(false);
  const [oidcEnabled, setOidcEnabled] = useState(false);
  const [authRole, setAuthRole] = useState<AuthRole | null>(null);
  const [envRoles, setEnvRoles] = useState<Record<string, AuthRole | null> | undefined>(undefined);
  // D2: the API tokens tab only exists in server mode with auth enforced
  const [tokensEnabled, setTokensEnabled] = useState(false);
  // SH-1: invitations exist only in server mode with sign-in
  const [sharingEnabled, setSharingEnabled] = useState(false);
  const [desktopMode, setDesktopMode] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authUser, setAuthUser] = useState<SettingsUser>(null);
  /** SH-5: the folder / environment the Share dialog is open for. */
  const [shareTarget, setShareTarget] = useState<{
    type: 'environment' | 'folder';
    envId: string;
    folderId?: string;
  } | null>(null);
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(() => {
    // Home (`/`) must not auto-open a remembered org — only deep links do.
    const boot = readBootLocation();
    // leftover: Settings links (?settings= or the old ?tab=keys|tokens|audit)
    // keep the org you were in, so the switcher is not blank there
    if (!boot.workspaceId && !boot.envId && !boot.settings) return null;
    if (typeof window === 'undefined') return null;
    return localStorage.getItem(ORG_KEY);
  });
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    () => {
      const boot = readBootLocation();
      if (boot.workspaceId) return boot.workspaceId;
      // Home: no localStorage restore — user must choose
      if (!boot.envId && !boot.settings) return null;
      if (typeof window === 'undefined') return null;
      return localStorage.getItem(WORKSPACE_KEY);
    }
  );
  const [lastWorkspaceId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return localStorage.getItem(WORKSPACE_KEY);
  });
  const [selectedEnvId, setSelectedEnvId] = useState<string | null>(() =>
    readBootLocation().envId
  );
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(() =>
    readBootLocation().routeId
  );
  const [selectedProtocolItemId, setSelectedProtocolItemId] = useState<
    string | null
  >(null);
  const [selectedResponseId, setSelectedResponseId] = useState<string | null>(null);
  const [logs, setLogs] = useState<RequestLogEntry[]>([]);
  const [cassetteDoc, setCassetteDoc] = useState<CassetteDocument>(
    createEmptyCassette()
  );
  const [cassetteBytes, setCassetteBytes] = useState(0);
  const [scenarioView, setScenarioView] = useState<ScenarioView | null>(null);
  useEffect(() => {
    setScenarioView(null);
  }, [selectedEnvId]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** M4: the header row the server refused on the last save. */
  const [headerError, setHeaderError] = useState<{ responseId: string | null; index: number; message: string } | null>(null);
  /** RP-1: the server's invalid_route_path message for the open route. */
  const [pathError, setPathError] = useState<string | null>(null);
  useEffect(() => setPathError(null), [selectedRouteId]);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [draftRoute, setDraftRoute] = useState<RouteDefinition | null>(null);
  const [tab, setTab] = useState<StudioTab>(() => readBootLocation().tab);
  const [openApiText, setOpenApiText] = useState('');
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);
  // leftover: the summary belongs to one env and one visit of the Import tab
  useEffect(() => setImportSummary(null), [tab, selectedEnvId]);
  /** U1: re-import replaces routes with the same method + path (after a confirm). */
  const [replaceMatching, setReplaceMatching] = useState(false);
  // issue 5: resizable, collapsible left panel (persisted, Ctrl/Cmd+B)
  const sidebar = useSidebarLayout();
  const sidebarCollapsed = sidebar.collapsed;
  // the right panel's width, held to what fits next to the left panel
  const rightPanel = useRightPanelWidth(sidebar.collapsed ? 0 : sidebar.width);
  const [logsCollapsed, setLogsCollapsed] = useState(false);
  const [chromeMenuOpen, setChromeMenuOpen] = useState(false);
  const chromeMenuRef = useRef<HTMLDivElement | null>(null);
  const selectedEnvIdRef = useRef<string | null>(null);
  const selectedRouteIdRef = useRef<string | null>(null);
  const selectedWorkspaceIdRef = useRef<string | null>(null);

  selectedEnvIdRef.current = selectedEnvId;
  selectedRouteIdRef.current = selectedRouteId;
  selectedWorkspaceIdRef.current = selectedWorkspaceId;

  // U2: /?settings=… (and the old ?tab=keys|tokens|audit) opens Settings, not the chooser
  const atHome = isStudioHomePath(activePath) && !urlLoc.settings;

  const orgWorkspaces = useMemo(
    () =>
      selectedOrgId
        ? workspaces.filter((w) => w.organizationId === selectedOrgId)
        : workspaces,
    [workspaces, selectedOrgId]
  );

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId]
  );

  const selectedEnv = useMemo(
    () => environments.find((e) => e.id === selectedEnvId) ?? null,
    [environments, selectedEnvId]
  );
  // U3: edit controls follow the role in this environment, shares included
  const access = envAccess(envRoles, selectedEnvId, authRole);
  const readOnly = !access.canEdit;
  const canEditEnv = useCallback(
    (envId: string) => envAccess(envRoles, envId, authRole).canEdit,
    [envRoles, authRole]
  );
  const selectedStatus = useMemo(
    () => statuses.find((s) => s.environmentId === selectedEnvId) ?? null,
    [statuses, selectedEnvId]
  );

  const draftResponse = useMemo(() => {
    if (!draftRoute) return null;
    return (
      draftRoute.responses.find((r) => r.id === selectedResponseId) ??
      draftRoute.responses[0] ??
      null
    );
  }, [draftRoute, selectedResponseId]);

  async function refresh(
    workspaceId = selectedWorkspaceIdRef.current,
    opts: { urgent?: boolean; home?: boolean } = {}
  ): Promise<{ envId: string | null; routeId: string | null }> {
    // First load without filter to discover orgs/workspaces if needed
    const bootstrap = await listEnvironments(workspaceId || undefined);

    const stayHome = staysHome(opts, {
      workspaceId,
      urlWorkspaceId: urlLoc.workspaceId,
      urlEnvId: urlLoc.envId,
      settings: urlLoc.settings
    });

    // Home catalog: load tenants, select nothing — never open orgs[0] for the user
    if (stayHome) {
      const applyHome = () => {
        setOrganizations((prev) =>
          sameJson(prev, bootstrap.organizations)
            ? prev
            : bootstrap.organizations
        );
        setWorkspaces((prev) =>
          sameJson(prev, bootstrap.workspaces) ? prev : bootstrap.workspaces
        );
        setStoreStats((prev) =>
          sameStore(prev, bootstrap.store) ? prev : bootstrap.store
        );
        setSelectedOrgId(null);
        setSelectedWorkspaceId(null);
        selectedWorkspaceIdRef.current = null;
        setSelectedEnvId(null);
        setSelectedRouteId(null);
        setDraftRoute(null);
        setEnvironments([]);
        setStatuses([]);
        setLogs([]);
        setBooted(true);
        urlReadyRef.current = true;
      };
      if (opts.urgent) applyHome();
      else startTransition(applyHome);
      return { envId: null, routeId: null };
    }

    // Prefer the requested / deep-linked workspace, then align org to it
    let nextWsId =
      workspaceId && bootstrap.workspaces.some((w) => w.id === workspaceId)
        ? workspaceId
        : null;

    // `/e/:envId` deep links: resolve owning workspace from the catalog
    if (!nextWsId && urlLoc.envId) {
      const owner = bootstrap.environments.find((e) => e.id === urlLoc.envId);
      if (owner?.workspaceId && bootstrap.workspaces.some((w) => w.id === owner.workspaceId)) {
        nextWsId = owner.workspaceId;
      }
    }

    const wsOrgId = nextWsId
      ? bootstrap.workspaces.find((w) => w.id === nextWsId)?.organizationId
      : null;

    const nextOrgId =
      (wsOrgId &&
        bootstrap.organizations.some((o) => o.id === wsOrgId) &&
        wsOrgId) ||
      (selectedOrgId &&
        bootstrap.organizations.some((o) => o.id === selectedOrgId) &&
        selectedOrgId) ||
      null;

    const scoped = nextOrgId
      ? bootstrap.workspaces.filter((w) => w.organizationId === nextOrgId)
      : bootstrap.workspaces;

    // Only fall back to first workspace when we already have an org from a
    // deep link / explicit switch — never from a bare home visit.
    if (!nextWsId && nextOrgId) {
      nextWsId = scoped[0]?.id ?? null;
    }

    // Do NOT auto-create environments here. New workspaces are seeded once on
    // the API; re-seeding on refresh made deletes look broken (env "comes back").
    const data =
      nextWsId && nextWsId !== workspaceId
        ? await listEnvironments(nextWsId)
        : nextWsId
          ? bootstrap
          : {
              ...bootstrap,
              environments: [] as EnvironmentDefinition[],
              statuses: [] as RuntimeStatus[]
            };

    const apply = () => {
      setOrganizations((prev) =>
        sameJson(prev, bootstrap.organizations) ? prev : bootstrap.organizations
      );
      setWorkspaces((prev) =>
        sameJson(prev, bootstrap.workspaces) ? prev : bootstrap.workspaces
      );
      setStoreStats((prev) =>
        sameStore(prev, bootstrap.store) ? prev : bootstrap.store
      );
      if (nextOrgId !== selectedOrgId) setSelectedOrgId(nextOrgId);
      if (nextWsId !== selectedWorkspaceIdRef.current) {
        setSelectedWorkspaceId(nextWsId);
        selectedWorkspaceIdRef.current = nextWsId;
      }
      setEnvironments((prev) =>
        sameEnvs(prev, data.environments) ? prev : data.environments
      );
      setEnvRoles((prev) => (sameJson(prev, data.roles) ? prev : data.roles));
      setStatuses((prev) =>
        sameStatuses(prev, data.statuses) ? prev : data.statuses
      );
      // Prefer URL deep-link only on non-switch loads; during org/ws switch the
      // URL still points at the previous env until we soft-write after apply.
      const preferUrlEnv = !opts.urgent;
      const preferredEnv =
        (preferUrlEnv &&
          urlLoc.envId &&
          data.environments.some((e) => e.id === urlLoc.envId) &&
          urlLoc.envId) ||
        (selectedEnvIdRef.current &&
          data.environments.some((e) => e.id === selectedEnvIdRef.current) &&
          selectedEnvIdRef.current) ||
        data.environments[0]?.id ||
        null;
      if (preferredEnv !== selectedEnvIdRef.current) {
        setSelectedEnvId(preferredEnv);
      }
      setBooted(true);
      urlReadyRef.current = true;
    };

    // What is selected once this load lands (refs only catch up on the next render):
    // a switch must not write the previous workspace's env or route id into the URL.
    const preferUrlEnvNow = !opts.urgent;
    const landedEnv =
      (preferUrlEnvNow && urlLoc.envId && data.environments.some((e) => e.id === urlLoc.envId) && urlLoc.envId) ||
      (selectedEnvIdRef.current && data.environments.some((e) => e.id === selectedEnvIdRef.current) && selectedEnvIdRef.current) ||
      data.environments[0]?.id ||
      null;
    const landed = liveSelection(
      data.environments,
      landedEnv,
      landedEnv === selectedEnvIdRef.current ? selectedRouteIdRef.current : preferUrlEnvNow ? urlLoc.routeId : null
    );
    if (opts.urgent) {
      selectedEnvIdRef.current = landed.envId;
      selectedRouteIdRef.current = landed.routeId;
    }

    // Org/workspace switches need a synchronous tree swap before clearing
    // `switching`; background polls can stay low-priority.
    if (opts.urgent) apply();
    else startTransition(apply);
    return landed;
  }

  function writePath(next: string, mode: 'push' | 'replace' = 'replace') {
    if (typeof window === 'undefined') return;
    const q = next.indexOf('?');
    const pathPart = (q >= 0 ? next.slice(0, q) : next) || '/';
    const searchPart = q >= 0 ? next.slice(q) : '';
    setSoftPath(pathPart);
    setSoftSearch(searchPart);
    if (mode === 'push') window.history.pushState(window.history.state, '', next);
    else window.history.replaceState(window.history.state, '', next);
  }

  function goHome(e?: { preventDefault(): void }) {
    e?.preventDefault();
    skipUrlWriteRef.current = true;
    setSelectedOrgId(null);
    setSelectedWorkspaceId(null);
    selectedWorkspaceIdRef.current = null;
    setSelectedEnvId(null);
    setSelectedRouteId(null);
    setDraftRoute(null);
    setEnvironments([]);
    setStatuses([]);
    setLogs([]);
    writePath('/', 'push');
    skipUrlWriteRef.current = false;
    refresh(null, { home: true, urgent: true }).catch((err) =>
      setError(err instanceof Error ? err.message : 'Failed to open home')
    );
  }

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (selectedOrgId) localStorage.setItem(ORG_KEY, selectedOrgId);
  }, [selectedOrgId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (selectedWorkspaceId) localStorage.setItem(WORKSPACE_KEY, selectedWorkspaceId);
  }, [selectedWorkspaceId]);

  const logsAbortRef = useRef<AbortController | null>(null);

  async function refreshLogs(envId: string) {
    logsAbortRef.current?.abort();
    const ac = new AbortController();
    logsAbortRef.current = ac;
    try {
      const data = await getLogs(envId);
      if (ac.signal.aborted) return;
      startTransition(() => {
        setLogs((prev) => (sameLogs(prev, data.logs) ? prev : data.logs));
      });
    } catch {
      /* aborted or network — ignore */
    }
  }

  function applyAuthStatus(status: Awaited<ReturnType<typeof getAuthStatus>> | null) {
    if (status) setOidcEnabled(Boolean(status.oidc?.enabled));
    setAuthRole(status ? effectiveAuthRole(status) : null);
    setTokensEnabled(Boolean(status?.tokensEnabled));
    setSharingEnabled(Boolean(status?.sharingEnabled));
    setDesktopMode(Boolean(status?.desktopMode));
    setAuthRequired(Boolean(status?.authRequired));
    setAuthUser(status?.user ?? null);
  }

  useEffect(() => {
    // OIDC callback lands with ?session=<token>
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      const session = sp.get('session');
      if (session) {
        setStoredApiKey(session);
        sp.delete('session');
        const next = `${window.location.pathname}${sp.toString() ? `?${sp}` : ''}`;
        window.history.replaceState({}, '', next);
        // SH-1: signing in to accept an invitation → finish accepting it
        if (readPendingInvite(window.sessionStorage)) {
          window.location.replace('/invite');
          return;
        }
      }
    }
    const boot = readBootLocation();
    const plan = bootRefreshPlan(boot, { workspaceId: selectedWorkspaceIdRef.current });
    refresh(plan.workspaceId, { home: plan.home }).catch((err) => setError(err.message));
    getAuthStatus()
      .then(applyAuthStatus)
      .catch(() => {
        setOidcEnabled(false);
        applyAuthStatus(null);
      });
  }, []);

  // Realtime: stream logs over SSE; apply deletes locally; reload on definition upserts
  useEffect(() => {
    return subscribeStudioEvents((type, data) => {
      if (type === 'heartbeat') return;
      if (type === 'log.entry') {
        const entry = (data as { entry?: RequestLogEntry })?.entry;
        if (!entry?.id) return;
        if (entry.environmentId !== selectedEnvIdRef.current) return;
        setLogs((prev) => {
          if (prev.some((l) => l.id === entry.id)) return prev;
          const next = [entry, ...prev];
          return next.length > 500 ? next.slice(0, 500) : next;
        });
        return;
      }
      if (type === 'log.cleared') {
        const environmentId = (data as { environmentId?: string })
          ?.environmentId;
        if (environmentId && environmentId === selectedEnvIdRef.current) {
          setLogs([]);
        }
        return;
      }
      if (type === 'runtime.status') {
        const payload = data as { statuses?: RuntimeStatus[] };
        if (payload?.statuses?.length) {
          setStatuses((prev) => {
            const map = new Map(prev.map((s) => [s.environmentId, s]));
            for (const s of payload.statuses!) map.set(s.environmentId, s);
            return [...map.values()];
          });
        }
        return;
      }
      if (type === 'environment.deleted') {
        const deletedId = (data as { environmentId?: string })?.environmentId;
        if (!deletedId) return;
        setEnvironments((prev) => {
          const next = prev.filter((e) => e.id !== deletedId);
          if (selectedEnvIdRef.current === deletedId) {
            const fallback = next[0]?.id ?? null;
            setSelectedEnvId(fallback);
            setSelectedRouteId(null);
            setDraftRoute(null);
            setLogs([]);
          }
          return next;
        });
        setStatuses((prev) =>
          prev.filter((s) => s.environmentId !== deletedId)
        );
        return;
      }
      refresh(selectedWorkspaceIdRef.current).catch(() => undefined);
    });
  }, []);

  // Tab from URL only when the URL tab changes (not when env data patches).
  useEffect(() => {
    if (urlLoc.tab !== tab) setTab(urlLoc.tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: URL is source of truth for tab
  }, [urlLoc.tab]);

  // Apply deep-link URL → workspace/env/route (back/forward + first paint)
  useEffect(() => {
    skipUrlWriteRef.current = true;

    if (urlLoc.workspaceId && urlLoc.workspaceId !== selectedWorkspaceIdRef.current) {
      setSelectedWorkspaceId(urlLoc.workspaceId);
      selectedWorkspaceIdRef.current = urlLoc.workspaceId;
      refresh(urlLoc.workspaceId).catch((err) => setError(err.message));
    }

    if (environments.length) {
      if (urlLoc.envId && environments.some((e) => e.id === urlLoc.envId)) {
        if (selectedEnvIdRef.current !== urlLoc.envId) {
          setSelectedEnvId(urlLoc.envId);
        }
        const env = environments.find((e) => e.id === urlLoc.envId)!;
        if (urlLoc.routeId && env.routes.some((r) => r.id === urlLoc.routeId)) {
          if (selectedRouteIdRef.current !== urlLoc.routeId) {
            setSelectedRouteId(urlLoc.routeId);
          }
        }
      }
      urlReadyRef.current = true;
    }

    const t = window.setTimeout(() => {
      skipUrlWriteRef.current = false;
    }, 0);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- drive from URL + env tree only
  }, [urlLoc.workspaceId, urlLoc.envId, urlLoc.routeId, environments]);

  // Selection → shareable path. Soft history write — never router.replace —
  // so Next does not remount page segments and flash the studio skeleton.
  // Stay on `/` until the user picks a workspace (home is not auto-rewritten).
  useEffect(() => {
    if (skipUrlWriteRef.current || !urlReadyRef.current || switching) return;
    if (atHome && !selectedWorkspaceId) return;
    const env =
      selectedEnvId && environments.some((e) => e.id === selectedEnvId)
        ? selectedEnvId
        : null;
    const route =
      env &&
      selectedRouteId &&
      environments
        .find((e) => e.id === env)
        ?.routes.some((r) => r.id === selectedRouteId)
        ? selectedRouteId
        : null;
    const ws =
      selectedWorkspaceId && workspaces.some((w) => w.id === selectedWorkspaceId)
        ? selectedWorkspaceId
        : null;
    if (!ws) return;
    const next = buildStudioPath({
      workspaceId: ws,
      envId: env,
      routeId: route,
      // SH-4: a folder link stays in the URL until a route is opened
      folderId: !route && env && env === urlLoc.envId ? urlLoc.folderId : null,
      tab,
      settings: urlLoc.settings
    });
    const current = buildStudioPath(urlLoc);
    if (next !== current) writePath(next, 'replace');
  }, [
    selectedWorkspaceId,
    selectedEnvId,
    selectedRouteId,
    tab,
    environments,
    workspaces,
    urlLoc,
    switching,
    atHome
  ]);

  useEffect(() => {
    if (!selectedEnvId) return;
    const env = environments.find((e) => e.id === selectedEnvId);
    if (!env) return;
    const preferUrlRoute =
      urlLoc.envId === selectedEnvId &&
      urlLoc.routeId &&
      env.routes.some((r) => r.id === urlLoc.routeId)
        ? urlLoc.routeId
        : null;
    const keep =
      selectedRouteIdRef.current &&
      env.routes.some((r) => r.id === selectedRouteIdRef.current);
    // U5: a folder link opens on the folder, not on the first route
    const folderLink = Boolean(
      urlLoc.envId === selectedEnvId &&
        urlLoc.folderId &&
        !urlLoc.routeId &&
        (env.folders ?? []).some((f) => f.id === urlLoc.folderId)
    );
    const nextRouteId = preferUrlRoute
      ? preferUrlRoute
      : keep
        ? selectedRouteIdRef.current
        : folderLink
          ? null
          : env.routes[0]?.id ?? null;
    if (nextRouteId !== selectedRouteIdRef.current) {
      setSelectedRouteId(nextRouteId);
    }
    // Only reload the draft when env/route selection changes — not on every
    // environments poll/SSE, which was wiping in-progress Mode edits (e.g.
    // switching to Lambda script before Save).
    const route = env.routes.find((r) => r.id === nextRouteId) ?? null;
    setDraftRoute((prev) => {
      if (
        prev &&
        route &&
        prev.id === route.id &&
        selectedEnvIdRef.current === selectedEnvId
      ) {
        return prev;
      }
      return route ? structuredClone(route) : null;
    });
    setSelectedResponseId((prev) => {
      if (prev && route?.responses.some((r) => r.id === prev)) return prev;
      return route?.responses[0]?.id ?? null;
    });
    refreshLogs(env.id).catch(() => undefined);
  }, [selectedEnvId, environments, urlLoc.envId, urlLoc.routeId, urlLoc.folderId]);

  useEffect(() => {
    if (!selectedEnvId) {
      setCassetteDoc(createEmptyCassette());
      return;
    }
    getCassette(selectedEnvId)
      .then((data) => {
        setCassetteDoc(data.cassette);
        setCassetteBytes(data.stats?.bytes ?? 0);
      })
      .catch(() => setCassetteDoc(createEmptyCassette()));
  }, [selectedEnvId]);

  useEffect(() => {
    if (!selectedEnvId || !selectedRouteId) {
      setDraftRoute(null);
      return;
    }
    const env = environments.find((e) => e.id === selectedEnvId);
    const route = env?.routes.find((r) => r.id === selectedRouteId);
    setDraftRoute(route ? structuredClone(route) : null);
    setSelectedResponseId(route?.responses[0]?.id ?? null);
  }, [selectedRouteId]);

  useEffect(() => {
    if (!chromeMenuOpen) return;
    const onPointer = (e: MouseEvent) => {
      if (!chromeMenuRef.current?.contains(e.target as Node)) {
        setChromeMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setChromeMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [chromeMenuOpen]);

  useEffect(() => {
    if (!selectedEnvId) return;
    const envId = selectedEnvId;
    // Logs stream via SSE; poll is a rare safety net (missed events / reconnect)
    const intervalMs = 60_000;

    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      refreshLogs(envId).catch(() => undefined);
      listRuntimeStatuses(selectedWorkspaceIdRef.current)
        .then((data) => {
          startTransition(() => {
            setStatuses((prev) =>
              sameStatuses(prev, data.statuses) ? prev : data.statuses
            );
            setStoreStats((prev) =>
              sameStore(prev, data.store) ? prev : data.store
            );
          });
        })
        .catch(() => undefined);
    };

    const timer = setInterval(tick, intervalMs);
    const onVis = () => {
      if (!document.hidden) {
        refreshLogs(envId).catch(() => undefined);
        tick();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [selectedEnvId]);

  function patchResponse(patch: Partial<RouteResponse>) {
    if (!draftRoute || !draftResponse) return;
    setDraftRoute({
      ...draftRoute,
      responses: draftRoute.responses.map((r) =>
        r.id === draftResponse.id ? { ...r, ...patch } : r
      )
    });
  }

  function renderHeadersEditor(response: RouteResponse) {
    return (
      <HeadersTable
        label="Response headers"
        headers={response.headers}
        onChange={(headers) => {
          setHeaderError(null);
          patchResponse({ headers });
        }}
        serverError={headerError && (headerError.responseId === null || headerError.responseId === response.id) ? headerError : null}
      />
    );
  }

  /** ST-1: the Settings view is part of the URL (?settings=<section>). */
  const settingsSection = urlLoc.settings;
  function openSettings(section: SettingsSection) {
    writePath(buildStudioPath({ ...urlLoc, settings: section }), settingsSection ? 'replace' : 'push');
  }
  function closeSettings() {
    writePath(buildStudioPath({ ...urlLoc, settings: null }), 'push');
  }
  function panelToast(kind: 'ok' | 'fail', title: string, description?: string) {
    if (kind === 'ok') ok(title, description);
    else fail(description || title);
  }

  /** SH-4: the canonical link to a folder or environment (sign-in still applies). */
  function treeLink(envId: string, folderId?: string) {
    const env = environments.find((e) => e.id === envId);
    return folderLink(window.location.origin, {
      workspaceId: env?.workspaceId ?? selectedWorkspaceId,
      envId,
      folderId: folderId ?? null
    });
  }
  function onCopyTreeLink(target: { envId: string; folderId?: string }) {
    void navigator.clipboard.writeText(treeLink(target.envId, target.folderId)).then(
      () => ok('Link copied', 'Only people who can sign in here can open it.'),
      () => fail('Could not copy the link')
    );
  }

  function fail(message: string) {
    // Issue 1: a rate limit shows once, as the bottom countdown notice
    if (isRateLimitedMessage(message)) return;
    setError(message);
    toast.error(message);
  }

  // A failed action's banner belongs to the page it happened on: clear it
  // when the user navigates (route, folder, environment or settings).
  const locationKey = buildStudioPath(urlLoc);
  useEffect(() => {
    setError(null);
  }, [locationKey]);

  function ok(title: string, description?: string) {
    setError(null);
    toast.success(title, description);
  }

  async function onCreateEnvironment() {
    setBusy(true);
    setError(null);
    try {
      const n = environments.length + 1;
      const env = await createEnvironment({
        name: `Environment ${n}`,
        // Omit port — API picks the next free listen port
        workspaceId: selectedWorkspaceIdRef.current
      });
      await refresh(selectedWorkspaceIdRef.current);
      setSelectedEnvId(env.id);
      setSelectedRouteId(null);
      setTab('route');
      ok('Environment created', `${env.name} · empty · :${env.port}`);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Failed to create');
    } finally {
      setBusy(false);
    }
  }

  async function onSelectOrg(orgId: string) {
    if (orgId === selectedOrgId && !atHome) return;
    const first = workspaces.find((w) => w.organizationId === orgId);
    const nextWs = first?.id ?? null;
    if (!nextWs) {
      // an organization with no workspace: nothing from the previous one stays selected or in the URL
      setSelectedOrgId(orgId);
      setSelectedWorkspaceId(null);
      selectedWorkspaceIdRef.current = null;
      setSelectedEnvId(null);
      setSelectedRouteId(null);
      selectedEnvIdRef.current = null;
      selectedRouteIdRef.current = null;
      setDraftRoute(null);
      setEnvironments([]);
      setStatuses([]);
      setLogs([]);
      writePath('/', 'replace');
      return;
    }
    await onSelectWorkspace(nextWs);
  }

  async function onSelectWorkspace(workspaceId: string) {
    if (workspaceId === selectedWorkspaceIdRef.current && !atHome) return;
    const ws = workspaces.find((w) => w.id === workspaceId);
    // Keep previous env tree visible until refresh swaps atomically
    skipUrlWriteRef.current = true;
    setSwitching(true);
    if (ws) setSelectedOrgId(ws.organizationId);
    setSelectedWorkspaceId(workspaceId);
    selectedWorkspaceIdRef.current = workspaceId;
    try {
      const landed = await refresh(workspaceId, { urgent: true });
      // issue 3: remember for the home page and the org switcher
      if (ws) {
        pushRecent(RECENT_WORKSPACES_KEY, { id: ws.id, name: ws.name, organizationId: ws.organizationId });
        const org = organizations.find((o) => o.id === ws.organizationId);
        if (org) pushRecent(RECENT_ORGS_KEY, { id: org.id, name: org.name });
      }
      writePath(
        buildStudioPath({
          workspaceId,
          envId: landed.envId,
          routeId: landed.routeId,
          tab
        }),
        'push'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to switch workspace');
    } finally {
      setSwitching(false);
      skipUrlWriteRef.current = false;
    }
  }

  async function onCreateOrg() {
    let org: Organization | null = null;
    let ws: Workspace | null = null;
    // DE-1: the dialog stays open and shows a duplicate or invalid name inline
    const result = await promptForm({
      title: 'New organization',
      description: 'A tenant for teams and workspaces.',
      confirmLabel: 'Create organization',
      fields: [
        {
          name: 'name',
          label: 'Name',
          placeholder: 'Acme',
          required: true,
          maxLength: 120
        }
      ],
      submit: async (values) => {
        try {
          org = await createOrganization({ name: values.name! });
        } catch (err) {
          return fieldErrorsFrom(err, ['name'], 'Failed to create organization');
        }
        try {
          ws = await createWorkspace({ organizationId: org.id, name: 'Default', department: 'engineering' });
        } catch (err) {
          return fieldErrorsFrom(err, [], 'The organization was created, but its first workspace was not');
        }
      }
    });
    if (!result?.name || !org || !ws) return;
    const createdOrg: Organization = org;
    const createdWs: Workspace = ws;
    setBusy(true);
    setError(null);
    try {
      setSelectedOrgId(createdOrg.id);
      setSelectedWorkspaceId(createdWs.id);
      selectedWorkspaceIdRef.current = createdWs.id;
      await refresh(createdWs.id, { urgent: true });
      setSelectedEnvId(null);
      setSelectedRouteId(null);
      writePath(
        buildStudioPath({ workspaceId: createdWs.id, tab: 'route' }),
        'push'
      );
      ok('Organization created', `${createdOrg.name} — create an environment to start`);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Failed to open the new organization');
    } finally {
      setBusy(false);
    }
  }

  async function onCreateWorkspace(orgId: string | null = selectedOrgId) {
    if (!orgId) {
      fail('Create an organization first');
      return;
    }
    let ws: Workspace | null = null;
    const result = await promptForm({
      title: 'New workspace',
      description: 'A team or product space inside the selected organization.',
      confirmLabel: 'Create workspace',
      fields: [
        {
          name: 'name',
          label: 'Name',
          placeholder: 'Platform API',
          required: true,
          maxLength: 120
        },
        {
          name: 'department',
          label: 'Department',
          placeholder: 'engineering',
          hint: 'Optional label for filtering',
          maxLength: 120
        }
      ],
      // DE-1: "already exists" and other field errors show under the field
      submit: async (values) => {
        try {
          ws = await createWorkspace({
            organizationId: orgId,
            name: values.name!,
            department: values.department || undefined
          });
        } catch (err) {
          return fieldErrorsFrom(err, ['name', 'department'], 'Failed to create workspace');
        }
      }
    });
    if (!result?.name || !ws) return;
    const created: Workspace = ws;
    setBusy(true);
    setError(null);
    try {
      setSelectedOrgId(orgId);
      setSelectedWorkspaceId(created.id);
      selectedWorkspaceIdRef.current = created.id;
      await refresh(created.id, { urgent: true });
      setSelectedEnvId(null);
      setSelectedRouteId(null);
      writePath(
        buildStudioPath({ workspaceId: created.id, tab: 'route' }),
        'push'
      );
      ok('Workspace created', `${created.name} — create an environment to start`);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Failed to open the new workspace');
    } finally {
      setBusy(false);
    }
  }

  async function onDeleteOrg() {
    if (!selectedOrgId) return;
    const org = organizations.find((o) => o.id === selectedOrgId);
    const label = org?.name ?? 'this organization';
    const approved = await confirm({
      title: `Delete organization “${label}”?`,
      description:
        'This removes every workspace, environment, and route inside it. This cannot be undone.',
      confirmLabel: 'Delete organization',
      danger: true
    });
    if (!approved) return;

    const deletedId = selectedOrgId;
    const snapshot = {
      organizations,
      workspaces,
      environments,
      statuses,
      selectedOrgId,
      selectedWorkspaceId,
      selectedEnvId
    };
    const remainingOrgs = organizations.filter((o) => o.id !== deletedId);
    const remainingWs = workspaces.filter((w) => w.organizationId !== deletedId);
    setOrganizations(remainingOrgs);
    setWorkspaces(remainingWs);
    setEnvironments([]);
    setStatuses([]);
    setSelectedOrgId(remainingOrgs[0]?.id ?? null);
    setSelectedWorkspaceId(null);
    selectedWorkspaceIdRef.current = null;
    setSelectedEnvId(null);
    setSelectedRouteId(null);
    setDraftRoute(null);
    ok('Organization deleted', label);
    writePath('/', 'push');

    try {
      await deleteOrganization(deletedId);
      await refresh(null, { home: true, urgent: true });
    } catch (err) {
      setOrganizations(snapshot.organizations);
      setWorkspaces(snapshot.workspaces);
      setEnvironments(snapshot.environments);
      setStatuses(snapshot.statuses);
      setSelectedOrgId(snapshot.selectedOrgId);
      setSelectedWorkspaceId(snapshot.selectedWorkspaceId);
      selectedWorkspaceIdRef.current = snapshot.selectedWorkspaceId;
      setSelectedEnvId(snapshot.selectedEnvId);
      fail(err instanceof Error ? err.message : 'Failed to delete organization');
    }
  }

  async function onDeleteWorkspace() {
    if (!selectedWorkspaceId) return;
    const deletedId = selectedWorkspaceId;
    const snapshot = {
      workspaces,
      environments,
      statuses,
      selectedEnvId,
      selectedRouteId,
      draftRoute
    };
    const ws = workspaces.find((w) => w.id === deletedId);
    const label = ws?.name ?? 'this workspace';
    const approved = await confirm({
      title: `Delete workspace “${label}”?`,
      description:
        'This removes every environment and route inside it. This cannot be undone.',
      confirmLabel: 'Delete workspace',
      danger: true
    });
    if (!approved) return;

    // Optimistic: leave the workspace immediately; sync in background
    const remaining = workspaces.filter((w) => w.id !== deletedId);
    const nextWs =
      remaining.find((w) => w.organizationId === selectedOrgId) ??
      remaining[0] ??
      null;
    setWorkspaces(remaining);
    setSelectedWorkspaceId(nextWs?.id ?? null);
    selectedWorkspaceIdRef.current = nextWs?.id ?? null;
    setEnvironments([]);
    setStatuses([]);
    setSelectedEnvId(null);
    setSelectedRouteId(null);
    setDraftRoute(null);
    setLogs([]);
    ok('Workspace deleted', label);

    try {
      await deleteWorkspace(deletedId);
      await refresh(nextWs?.id ?? null);
    } catch (err) {
      setWorkspaces(snapshot.workspaces);
      setEnvironments(snapshot.environments);
      setStatuses(snapshot.statuses);
      setSelectedWorkspaceId(deletedId);
      selectedWorkspaceIdRef.current = deletedId;
      setSelectedEnvId(snapshot.selectedEnvId);
      setSelectedRouteId(snapshot.selectedRouteId);
      setDraftRoute(snapshot.draftRoute);
      fail(err instanceof Error ? err.message : 'Failed to delete workspace');
    }
  }

  async function onDeleteEnv(envId: string) {
    const env = environments.find((e) => e.id === envId);
    if (!env) return;
    const label = env.name;
    const approved = await confirm({
      title: `Delete environment “${label}”?`,
      description: 'All routes in this environment will be removed permanently.',
      confirmLabel: 'Delete environment',
      danger: true
    });
    if (!approved) return;

    const snapshot = environments;
    const statusSnapshot = statuses;
    const wasSelected = selectedEnvId === envId;
    const nextSelected =
      wasSelected
        ? environments.find((e) => e.id !== envId)?.id ?? null
        : selectedEnvId;

    setEnvironments((prev) => prev.filter((e) => e.id !== envId));
    setStatuses((prev) => prev.filter((s) => s.environmentId !== envId));
    if (wasSelected) {
      setSelectedEnvId(nextSelected);
      setSelectedRouteId(null);
      setDraftRoute(null);
      setLogs([]);
    }
    ok('Environment deleted', label);

    // Don't wait on stop — delete owns teardown on the server
    void stopEnvironment(envId).catch(() => undefined);
    try {
      await deleteEnvironment(envId, env.version);
    } catch (err) {
      setEnvironments(snapshot);
      setStatuses(statusSnapshot);
      if (wasSelected) setSelectedEnvId(envId);
      fail(err instanceof Error ? err.message : 'Failed to delete environment');
    }
  }

  async function onDeleteFolder(folderId: string) {
    if (!selectedEnv) return;
    const envId = selectedEnv.id;
    const folder = (selectedEnv.folders ?? []).find((f) => f.id === folderId);
    const label = folder?.name ?? folderId;
    const approved = await confirm({
      title: `Delete folder “${label}”?`,
      description:
        'Routes inside stay available and move to Ungrouped. Only the folder grouping is removed.',
      confirmLabel: 'Delete folder',
      danger: true
    });
    if (!approved) return;

    const snapshot = selectedEnv;
    const folders = (selectedEnv.folders ?? []).filter((f) => f.id !== folderId);
    const routes = selectedEnv.routes.map((r) =>
      r.folderId === folderId ? { ...r, folderId: null } : r
    );
    const optimistic = { ...selectedEnv, folders, routes };
    setEnvironments((prev) =>
      prev.map((e) => (e.id === envId ? optimistic : e))
    );
    ok('Folder deleted', label);

    try {
      const { environment } = await updateEnvironment(envId, {
        folders,
        routes
      });
      setEnvironments((prev) =>
        prev.map((e) => (e.id === environment.id ? environment : e))
      );
    } catch (err) {
      setEnvironments((prev) =>
        prev.map((e) => (e.id === envId ? snapshot : e))
      );
      fail(err instanceof Error ? err.message : 'Failed to delete folder');
    }
  }

  async function onToggleRuntime() {
    if (!selectedEnv || runtimeBusy) return;
    const env = selectedEnv;
    const wasRunning = Boolean(selectedStatus?.running);
    setError(null);
    setRuntimeBusy(true);
    // Optimistic status — badge flips immediately; no full env refresh
    setStatuses((prev) => {
      const others = prev.filter((s) => s.environmentId !== env.id);
      if (wasRunning) {
        return [
          ...others,
          {
            environmentId: env.id,
            running: false,
            port: env.port,
            protocol: env.tls?.enabled ? 'https' : 'http'
          }
        ];
      }
      const protocol = env.tls?.enabled ? 'https' : 'http';
      const host =
        typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1';
      const port =
        typeof window !== 'undefined' ? window.location.port || '3000' : '3000';
      return [
        ...others,
        {
          environmentId: env.id,
          running: true,
          port: env.port,
          protocol,
          baseUrl: `${protocol}://127.0.0.1:${env.port}`,
          gatewayPath: `http://${host}:${port}/m/${env.id}`,
          startedAt: new Date().toISOString()
        }
      ];
    });
    try {
      if (wasRunning) {
        const res = await stopEnvironment(env.id);
        if (res.status) {
          setStatuses((prev) => {
            const others = prev.filter((s) => s.environmentId !== env.id);
            return [...others, res.status!];
          });
        }
      } else {
        const status = await startEnvironment(env.id);
        setStatuses((prev) => {
          const others = prev.filter((s) => s.environmentId !== env.id);
          return [...others, status];
        });
        // RP-1: routes the router could not take are left out, not fatal
        const skipped = status.skippedRoutes ?? [];
        if (skipped.length) {
          toast.push({
            tone: 'error',
            durationMs: 12000,
            title: `${skipped.length} route${skipped.length === 1 ? '' : 's'} left out of ${env.name}`,
            description: `${skipped
              .slice(0, 3)
              .map((r) => `${r.method} ${r.path} (${r.message})`)
              .join('; ')}${skipped.length > 3 ? '; …' : ''}. Fix the path and save; every other route is running.`
          });
        }
      }
      void refreshLogs(env.id);
      ok(
        wasRunning ? 'Mock stopped' : 'Mock started',
        wasRunning
          ? `${env.name} is offline`
          : `${env.name} listening on :${env.port}`
      );
    } catch (err) {
      listRuntimeStatuses(selectedWorkspaceIdRef.current)
        .then((data) =>
          startTransition(() =>
            setStatuses((prev) =>
              sameStatuses(prev, data.statuses) ? prev : data.statuses
            )
          )
        )
        .catch(() => undefined);
      fail(err instanceof Error ? err.message : 'Runtime error');
    } finally {
      setRuntimeBusy(false);
    }
  }

  async function onAddFolder() {
    if (!selectedEnv) return;
    const result = await promptForm({
      title: 'New folder',
      description: 'Groups routes inside this environment (not a workspace).',
      confirmLabel: 'Create folder',
      fields: [
        {
          name: 'name',
          label: 'Folder name',
          placeholder: 'Payments',
          required: true,
          maxLength: 120
        }
      ]
    });
    if (!result?.name) return;
    const envId = selectedEnv.id;
    const maxOrder = Math.max(
      -1,
      ...(selectedEnv.folders ?? []).map((f) => f.sortOrder ?? 0)
    );
    const folder = {
      id: crypto.randomUUID().slice(0, 8),
      name: result.name,
      sortOrder: maxOrder + 1
    };
    const folders = [...(selectedEnv.folders ?? []), folder];
    const snapshot = selectedEnv;
    const optimistic = { ...selectedEnv, folders };
    setEnvironments((prev) =>
      prev.map((e) => (e.id === envId ? optimistic : e))
    );
    ok('Folder created', folder.name);
    try {
      const { environment } = await updateEnvironment(envId, { folders });
      setEnvironments((prev) =>
        prev.map((e) => (e.id === environment.id ? environment : e))
      );
    } catch (err) {
      setEnvironments((prev) =>
        prev.map((e) => (e.id === envId ? snapshot : e))
      );
      fail(err instanceof Error ? err.message : 'Folder failed');
    }
  }

  async function onSaveRoute() {
    if (!selectedEnv || !draftRoute) return;

    for (const response of draftRoute.responses) {
      if (response.mode === 'script') {
        const check = validateHandlerScript(response.script?.source ?? '');
        if (!check.ok) {
          fail(`Script syntax: ${check.message}`);
          return;
        }
      }
      if (response.mode === 'forward-mutate') {
        const check = validateHandlerScript(
          response.forwardMutate?.script?.source ?? ''
        );
        if (!check.ok) {
          fail(`Mutation handler syntax: ${check.message}`);
          return;
        }
      }
    }

    setBusy(true);
    try {
      const exists = selectedEnv.routes.some((r) => r.id === draftRoute.id);
      const next = await upsertRoute(selectedEnv.id, draftRoute, !exists);
      setEnvironments((prev) =>
        prev.map((e) => (e.id === next.id ? next : e))
      );
      setSelectedRouteId(draftRoute.id);
      setHeaderError(null);
      setPathError(null);
      ok('Route saved', `${draftRoute.method} ${draftRoute.path}`);
    } catch (err) {
      // M4: the server names the header row it refused; show it on that row
      if (err instanceof ApiError && err.reason === 'invalid_header' && typeof err.body?.index === 'number') {
        setHeaderError({ responseId: typeof err.body.responseId === 'string' ? err.body.responseId : null, index: err.body.index, message: err.message });
      }
      if (err instanceof ApiError && err.reason === 'invalid_route_path') setPathError(err.message);
      fail(err instanceof Error ? err.message : 'Failed to save route');
    } finally {
      setBusy(false);
    }
  }

  function openProtocol(
    kind: ProtocolWorkspaceKind,
    opts?: { enable?: boolean; itemId?: string | null }
  ) {
    if (!selectedEnv) return;
    if (opts?.enable) {
      const result = addOrEnableProtocol(selectedEnv.protocols, kind);
      patchEnv({ protocols: result.protocols });
      setSelectedProtocolItemId(opts.itemId ?? result.itemId);
    } else {
      setSelectedProtocolItemId(opts?.itemId ?? null);
    }
    setSelectedRouteId(null);
    setTab(kind);
    // Persist protocol tab immediately so env patches don't snap back to REST.
    if (selectedWorkspaceId) {
      writePath(
        buildStudioPath({
          workspaceId: selectedWorkspaceId,
          envId: selectedEnv.id,
          tab: kind
        }),
        'replace'
      );
    }
  }

  async function onAddRoute(
    kind: 'http' | 'script' | 'forward' | 'crud' | 'ws' | 'file' = 'http'
  ) {
    if (!selectedEnv) return;
    let route = createDefaultRoute({
      method: kind === 'ws' ? 'WS' : 'GET',
      type: kind === 'ws' ? 'ws' : kind === 'crud' ? 'crud' : 'http',
      path: kind === 'crud' ? '/users' : kind === 'ws' ? '/ws' : '/new-route'
    });
    if (kind === 'script') {
      route = {
        ...route,
        responses: [
          createDefaultResponse({
            mode: 'script',
            script: { source: DEFAULT_SCRIPT_TEMPLATE }
          })
        ]
      };
    }
    if (kind === 'forward') {
      route = {
        ...route,
        method: 'POST',
        path: '/v1/charges-live',
        responses: [
          createDefaultResponse({
            mode: 'forward-mutate',
            forwardMutate: {
              originBaseUrl: 'https://example.com',
              forwardHeaders: true,
              script: { source: DEFAULT_FORWARD_MUTATE_TEMPLATE },
              faults: {}
            }
          })
        ]
      };
    }
    if (kind === 'file') {
      route = {
        ...route,
        responses: [
          createDefaultResponse({
            mode: 'file',
            filePath: '/tmp/mockora-sample.json',
            body: ''
          })
        ]
      };
    }
    if (kind === 'crud') {
      route = {
        ...route,
        type: 'crud',
        method: 'GET',
        responses: [
          createDefaultResponse({
            mode: 'crud',
            databucketId: selectedEnv.data[0]?.id ?? 'users',
            body: ''
          })
        ]
      };
    }
    setBusy(true);
    try {
      const next = await upsertRoute(selectedEnv.id, route, true);
      setEnvironments((prev) =>
        prev.map((e) => (e.id === next.id ? next : e))
      );
      setSelectedRouteId(route.id);
      setTab('route');
      ok('REST route added', `${route.method} ${route.path}`);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Failed to add route');
    } finally {
      setBusy(false);
    }
  }

  function onAddProtocol(kind: ProtocolWorkspaceKind) {
    if (!selectedEnv) return;
    const alreadyOn =
      kind === 'graphql'
        ? selectedEnv.protocols?.graphql.enabled
        : kind === 'soap'
          ? selectedEnv.protocols?.soap.enabled
          : selectedEnv.protocols?.grpc.enabled;
    const result = addOrEnableProtocol(selectedEnv.protocols, kind);
    patchEnv({ protocols: result.protocols });
    openProtocol(kind, { itemId: result.itemId });
    if (alreadyOn) {
      ok(
        kind === 'grpc' ? 'Method added' : 'Operation added',
        kind === 'graphql'
          ? 'New GraphQL operation — edit name and response JSON'
          : kind === 'soap'
            ? 'New SOAP operation — edit name and response XML'
            : 'New gRPC method — edit service, method, and response'
      );
    } else {
      ok(
        `${kind === 'graphql' ? 'GraphQL' : kind === 'soap' ? 'SOAP' : 'gRPC'} ready`,
        'Add more anytime with + Add or the + next to the protocol'
      );
    }
  }

  async function onRenameEnv(envId: string, name: string) {
    const prev = environments.find((e) => e.id === envId);
    if (!prev || prev.name === name) return;
    setEnvironments((list) =>
      list.map((e) => (e.id === envId ? { ...e, name } : e))
    );
    try {
      const { environment } = await updateEnvironment(envId, { name });
      setEnvironments((list) =>
        list.map((e) => (e.id === environment.id ? environment : e))
      );
      ok('Environment renamed', name);
    } catch (err) {
      setEnvironments((list) =>
        list.map((e) => (e.id === envId ? prev : e))
      );
      fail(err instanceof Error ? err.message : 'Rename failed');
    }
  }

  async function onReorderEnvs(orderedIds: string[]) {
    if (!selectedWorkspaceId) return;
    const snapshot = environments;
    const byId = new Map(environments.map((e) => [e.id, e]));
    const optimistic: EnvironmentDefinition[] = [];
    for (let i = 0; i < orderedIds.length; i++) {
      const env = byId.get(orderedIds[i]!);
      if (env) optimistic.push({ ...env, sortOrder: i });
    }
    setEnvironments(optimistic);
    const wsId = selectedWorkspaceId;
    try {
      const { environments: next, envOrderVersion } = await reorderEnvironments(
        wsId,
        orderedIds,
        workspaces.find((w) => w.id === wsId)?.envOrderVersion
      );
      setEnvironments(next);
      setWorkspaces((prev) => prev.map((w) => (w.id === wsId ? { ...w, envOrderVersion } : w)));
    } catch (err) {
      setEnvironments(snapshot);
      if (err instanceof VersionConflictError) {
        // D-3: someone else reordered (or edited) this workspace; reload, don't overwrite
        fail('The environment order changed elsewhere. Reloaded the latest order; please redo your move.');
        refresh().catch(() => undefined);
        return;
      }
      fail(err instanceof Error ? err.message : 'Reorder failed');
    }
  }

  function cloneRoute(route: RouteDefinition): RouteDefinition {
    const path = /(?:\s\(copy\)|-copy)$/.test(route.path)
      ? `${route.path}-copy`
      : `${route.path}-copy`;
    return {
      ...structuredClone(route),
      id: crypto.randomUUID(),
      path,
      documentation: route.documentation ?? '',
      responses: route.responses.map((r) => ({
        ...structuredClone(r),
        id: crypto.randomUUID()
      }))
    };
  }

  async function onDuplicateRoute(routeId: string, targetEnvId?: string) {
    const sourceEnv =
      environments.find((e) => e.routes.some((r) => r.id === routeId)) ??
      selectedEnv;
    if (!sourceEnv) return;
    const route = sourceEnv.routes.find((r) => r.id === routeId);
    if (!route) return;
    const destId = targetEnvId ?? sourceEnv.id;
    const clone = cloneRoute(route);
    setBusy(true);
    try {
      const nextEnv = await upsertRoute(destId, clone, true);
      setEnvironments((prev) =>
        prev.map((e) => (e.id === nextEnv.id ? nextEnv : e))
      );
      setSelectedEnvId(destId);
      setSelectedRouteId(clone.id);
      setSelectedProtocolItemId(null);
      setTab('route');
      ok(
        'Route duplicated',
        targetEnvId
          ? `${clone.method} ${clone.path} → ${nextEnv.name}`
          : `${clone.method} ${clone.path}`
      );
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Duplicate failed');
    } finally {
      setBusy(false);
    }
  }

  async function onToggleRoute(routeId: string) {
    const env =
      environments.find((e) => e.routes.some((r) => r.id === routeId)) ??
      selectedEnv;
    if (!env) return;
    const route = env.routes.find((r) => r.id === routeId);
    if (!route) return;
    const nextRoute = { ...route, enabled: route.enabled === false };
    const snapshot = env;
    setEnvironments((prev) =>
      prev.map((e) =>
        e.id === env.id
          ? {
              ...e,
              routes: e.routes.map((r) => (r.id === routeId ? nextRoute : r))
            }
          : e
      )
    );
    try {
      const nextEnv = await upsertRoute(env.id, nextRoute, false);
      setEnvironments((prev) =>
        prev.map((e) => (e.id === nextEnv.id ? nextEnv : e))
      );
      ok(
        nextRoute.enabled === false ? 'Route disabled' : 'Route enabled',
        `${nextRoute.method} ${nextRoute.path}`
      );
    } catch (err) {
      setEnvironments((prev) =>
        prev.map((e) => (e.id === env.id ? snapshot : e))
      );
      fail(err instanceof Error ? err.message : 'Toggle failed');
    }
  }

  function onCopyRoutePath(routeId: string) {
    const env =
      environments.find((e) => e.routes.some((r) => r.id === routeId)) ??
      selectedEnv;
    const route = env?.routes.find((r) => r.id === routeId);
    if (!env || !route) return;
    const prefix = (env.endpointPrefix || '').replace(/\/$/, '');
    const path = route.path.startsWith('/') ? route.path : `/${route.path}`;
    const text = `${route.method} ${prefix}${path}`;
    void navigator.clipboard.writeText(text).then(
      () => ok('Path copied', text),
      () => fail('Could not copy path')
    );
  }

  function onCopyRouteCurl(routeId: string) {
    const env =
      environments.find((e) => e.routes.some((r) => r.id === routeId)) ??
      selectedEnv;
    const route = env?.routes.find((r) => r.id === routeId);
    if (!env || !route) return;
    const url = joinUrl(
      `${studioOrigin()}${gatewayPath(env.id)}`,
      fillTryItPath(route.path, sampleParamValues(pathParams(route.path), route.requestSample)).path,
      env.endpointPrefix
    );
    const curl = buildCurlCommand({
      method: route.method,
      url,
      auth: Boolean(getStoredApiKey())
    });
    void navigator.clipboard.writeText(curl).then(
      () => ok('curl copied', url),
      () => fail('Could not copy curl')
    );
  }

  async function onDeleteRoute(routeId?: string) {
    const env =
      (routeId
        ? environments.find((e) => e.routes.some((r) => r.id === routeId))
        : null) ?? selectedEnv;
    const route =
      (routeId ? env?.routes.find((r) => r.id === routeId) : null) ?? draftRoute;
    if (!env || !route) return;
    const envId = env.id;
    const deletedId = route.id;
    const label = `${route.method} ${route.path}`;
    const approved = await confirm({
      title: `Delete route ${label}?`,
      description: 'This permanently removes the route and all of its responses.',
      confirmLabel: 'Delete route',
      danger: true
    });
    if (!approved) return;

    const snapshot = env;
    const remaining = env.routes.filter((r) => r.id !== deletedId);
    const optimistic = { ...env, routes: remaining };
    setEnvironments((prev) =>
      prev.map((e) => (e.id === envId ? optimistic : e))
    );
    setSelectedRouteId((cur) =>
      cur === deletedId ? remaining[0]?.id ?? null : cur
    );
    ok('Route deleted', label);

    try {
      const nextEnv = await deleteRoute(envId, deletedId);
      setEnvironments((prev) =>
        prev.map((e) => (e.id === nextEnv.id ? nextEnv : e))
      );
      setSelectedRouteId((cur) =>
        cur && nextEnv.routes.some((r) => r.id === cur)
          ? cur
          : nextEnv.routes[0]?.id ?? null
      );
    } catch (err) {
      setEnvironments((prev) =>
        prev.map((e) => (e.id === envId ? snapshot : e))
      );
      setSelectedRouteId(deletedId);
      fail(err instanceof Error ? err.message : 'Failed to delete route');
    }
  }

  // U6: rename a folder inline (menu, double-click or F2); only `folders` is sent
  async function onRenameFolder(envId: string, folderId: string, name: string) {
    const env = environments.find((e) => e.id === envId);
    if (!env) return;
    const folders = renameFolder(env.folders ?? [], folderId, name);
    if (!folders) return;
    const previousFolders = env.folders ?? [];
    setEnvironments((prev) => prev.map((e) => (e.id === envId ? { ...e, folders } : e)));
    try {
      const { environment } = await updateEnvironment(envId, { folders });
      setEnvironments((prev) => prev.map((e) => (e.id === environment.id ? environment : e)));
      ok('Folder renamed', name.trim());
    } catch (err) {
      setEnvironments((prev) => rollbackFolderOrder(prev, envId, previousFolders));
      fail(errorMessage(err, 'Folder rename failed'));
    }
  }

  async function onReorderFolders(envId: string, orderedFolderIds: string[]) {
    const env = environments.find((e) => e.id === envId);
    if (!env) return;
    // FD-1: array order is the truth; FD-5: remember only the folder order
    const folders = orderFolders(env.folders ?? [], orderedFolderIds);
    const previousFolders = env.folders ?? [];
    setEnvironments((prev) =>
      prev.map((e) => (e.id === envId ? { ...e, folders } : e))
    );
    try {
      // A6: If-Match with the edited version; only `folders` is sent (FD-4)
      const { environment } = await updateEnvironment(envId, { folders });
      setEnvironments((prev) =>
        prev.map((e) => (e.id === environment.id ? environment : e))
      );
    } catch (err) {
      setEnvironments((prev) => rollbackFolderOrder(prev, envId, previousFolders));
      fail(err instanceof Error ? err.message : 'Folder reorder failed');
    }
  }

  async function onSaveSettings() {
    if (!selectedEnv) return;
    setBusy(true);
    try {
      // FD-4: folders/routes/data are never part of a Settings save
      const { environment } = await updateEnvironment(selectedEnv.id, settingsPatch(selectedEnv, createDefaultProtocols()));
      setEnvironments((prev) =>
        prev.map((e) => (e.id === environment.id ? environment : e))
      );
      ok('Settings saved', environment.name);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setBusy(false);
    }
  }

  async function onClearCassette() {
    if (!selectedEnv) return;
    // UI-1: always confirm first
    const approved = await confirm({ ...CLEAR_CASSETTE_CONFIRM });
    if (!approved) return;
    try {
      const view = await clearCassette(selectedEnv.id);
      setCassetteDoc(view.cassette);
      setCassetteBytes(view.stats.bytes);
      ok('Cassette cleared', 'Replay session reset');
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Clear failed');
    }
  }

  async function loadScenarios() {
    if (!selectedEnv) return;
    try {
      setScenarioView(await getScenarios(selectedEnv.id));
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Could not load scenario state');
    }
  }

  async function onResetScenarios(name?: string) {
    if (!selectedEnv) return;
    try {
      setScenarioView(await apiResetScenarios(selectedEnv.id, name));
      ok(name ? `Scenario “${name}” reset` : 'Scenarios and sequences reset', 'Request journal kept');
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Reset failed');
    }
  }

  async function onResetCassetteSession() {
    if (!selectedEnv) return;
    try {
      await resetCassetteSession(selectedEnv.id);
      ok('Replay session reset', 'Occurrences and idempotency cache cleared');
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Reset failed');
    }
  }

  async function onRotateEnvToken() {
    if (!selectedEnv) return;
    try {
      const created = await rotateEnvToken(selectedEnv.id);
      const copied = await (navigator.clipboard?.writeText(created.token).then(() => true) ?? Promise.resolve(false)).catch(() => false);
      // N1: the new token is shown once, in a notice that stays until dismissed
      toast.push({
        tone: 'success',
        durationMs: 0,
        title: copied ? 'Environment token rotated (copied to clipboard)' : 'Environment token rotated',
        description: `Shown once. Store it now and send it as ${created.header}: ${created.token}`
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Rotate failed');
    }
  }

  function patchEnv(patch: Partial<EnvironmentDefinition>) {
    if (!selectedEnv) return;
    setEnvironments((prev) =>
      prev.map((e) => (e.id === selectedEnv.id ? { ...e, ...patch } : e))
    );
  }

  const isDesktop = storeStats?.runtime === 'desktop' || desktopMode;
  const planeHint = isDesktop
    ? 'desktop · file'
    : storeStats
      ? `${storeStats.mode}${storeStats.redis ? ' · redis' : ' · mem'}`
      : null;

  const statusTitle = [
    selectedStatus?.running && selectedEnv
      ? `Direct :${selectedEnv.port} · Gateway ${gatewayPath(selectedEnv.id)}`
      : null,
    planeHint
  ]
    .filter(Boolean)
    .join(' · ');

  const chromeNav = !isDesktop ? (
    <nav className="chrome-nav" aria-label="Organization and workspace">
      <OrgSwitcher
        currentId={selectedOrgId}
        organizations={organizations}
        onSelect={(id) => void onSelectOrg(id)}
        disabled={busy || switching || !organizations.length}
      />
      <span className="chrome-sep" aria-hidden>
        /
      </span>
      <Select
        className="chrome-select"
        aria-label="Workspace"
        value={selectedWorkspaceId ?? ''}
        onChange={(e) => void onSelectWorkspace(e.target.value)}
        disabled={busy || switching || !orgWorkspaces.length}
      >
        {orgWorkspaces.map((ws) => (
          <option key={ws.id} value={ws.id}>
            {ws.name}
            {ws.department ? ` · ${ws.department}` : ''}
          </option>
        ))}
      </Select>
    </nav>
  ) : (
    <span className="chrome-nav-meta" title="Local desktop — file storage">
      Local desktop
    </span>
  );

  const runtimeControls = (
    <div className="runtime-controls">
      {selectedStatus?.running ? (
        <span className="status-pill live" title={statusTitle || undefined}>
          <span className="pulse-dot" aria-hidden />
          live :{selectedEnv?.port}
        </span>
      ) : (
        <span className="status-pill" title={statusTitle || undefined}>
          stopped
        </span>
      )}
      {selectedStatus?.running && selectedStatus.grpcPort ? (
        <span
          className="status-pill"
          title={
            selectedStatus.grpcBaseUrl
              ? `gRPC ${selectedStatus.grpcBaseUrl}`
              : `gRPC :${selectedStatus.grpcPort}`
          }
        >
          grpc :{selectedStatus.grpcPort}
        </span>
      ) : null}
      <button
        className={`btn ${selectedStatus?.running ? 'danger' : 'cta'}`}
        onClick={() => void onToggleRuntime()}
        disabled={runtimeBusy || !selectedEnv}
      >
        {runtimeBusy
          ? selectedStatus?.running
            ? 'Starting…'
            : 'Stopping…'
          : selectedStatus?.running
            ? 'Stop'
            : 'Start'}
      </button>
      <button
        type="button"
        className={`btn ghost chrome-menu-trigger chrome-gear${settingsSection ? ' active' : ''}`}
        aria-label="Settings"
        title="Settings (API keys, members, email, audit)"
        aria-pressed={Boolean(settingsSection)}
        onClick={() => (settingsSection ? closeSettings() : openSettings('profile'))}
      >
        ⚙
      </button>
      <div className="chrome-menu" ref={chromeMenuRef}>
        <button
          type="button"
          className="btn ghost chrome-menu-trigger"
          aria-label="More settings"
          aria-expanded={chromeMenuOpen}
          aria-haspopup="menu"
          onClick={() => setChromeMenuOpen((v) => !v)}
        >
          ⋯
        </button>
        {chromeMenuOpen ? (
          <div className="chrome-menu-panel" role="menu">
            <div className="chrome-menu-section">
              <ThemeAppearance />
            </div>
            <div className="chrome-menu-section">
              <button
                type="button"
                className="chrome-menu-item"
                role="menuitem"
                onClick={() => {
                  setChromeMenuOpen(false);
                  openSettings('api-keys');
                }}
              >
                Settings · API keys &amp; tokens
              </button>
              <label className="chrome-menu-field">
                <span>API token</span>
                <input
                  className="tenant-input secret-text"
                  type="text"
                  name="mockora-studio-token"
                  inputMode="text"
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  placeholder="optional"
                  defaultValue={getStoredApiKey()}
                  autoComplete="off"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-bwignore="true"
                  data-form-type="other"
                  onBlur={(e) => {
                    setStoredApiKey(e.target.value.trim());
                    refresh().catch((err) => setError(err.message));
                    getAuthStatus()
                      .then(applyAuthStatus)
                      .catch(() => applyAuthStatus(null));
                  }}
                  title="Stored locally; sent as Bearer when auth is enabled"
                />
              </label>
              {oidcEnabled ? (
                <a className="chrome-menu-item" href="/api/auth/oidc/login" role="menuitem">
                  Sign in with SSO
                </a>
              ) : null}
              {authRole ? (
                <p className="chrome-menu-meta">Role · {authRole}</p>
              ) : null}
              {planeHint ? (
                <p className="chrome-menu-meta">{planeHint}</p>
              ) : null}
            </div>
            {!isDesktop ? (
              <div className="chrome-menu-section">
                <button
                  type="button"
                  className="chrome-menu-item"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setChromeMenuOpen(false);
                    void onCreateOrg();
                  }}
                >
                  New organization
                </button>
                <button
                  type="button"
                  className="chrome-menu-item"
                  role="menuitem"
                  disabled={busy || !selectedOrgId}
                  onClick={() => {
                    setChromeMenuOpen(false);
                    void onCreateWorkspace();
                  }}
                >
                  New workspace
                </button>
                <button
                  type="button"
                  className="chrome-menu-item danger"
                  role="menuitem"
                  disabled={busy || !selectedWorkspaceId || orgWorkspaces.length < 1}
                  onClick={() => {
                    setChromeMenuOpen(false);
                    void onDeleteWorkspace();
                  }}
                >
                  Delete workspace
                </button>
                <button
                  type="button"
                  className="chrome-menu-item danger"
                  role="menuitem"
                  disabled={busy || !selectedOrgId || organizations.length < 1}
                  onClick={() => {
                    setChromeMenuOpen(false);
                    void onDeleteOrg();
                  }}
                >
                  Delete organization
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );

  const brandLink = (
    <Link
      className="brand"
      href="/"
      title="Mockora studio home"
      onClick={(e) => goHome(e)}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- 18px static SVG logo */}
      <img className="brand-logo" src="/logo.svg" alt="" width={18} height={18} />
      <div className="brand-mark">Mockora</div>
    </Link>
  );

  const lastWorkspace =
    lastWorkspaceId
      ? workspaces.find((w) => w.id === lastWorkspaceId) ?? null
      : null;
  const lastOrg = lastWorkspace
    ? organizations.find((o) => o.id === lastWorkspace.organizationId) ?? null
    : null;

  // issue 3: home shows recent workspaces (then the latest changed), not every org's full list
  const homeView = new URLSearchParams(activeSearch).get('view') === 'workspaces' ? 'workspaces' : 'home';
  const homeRecents = atHome ? recentWorkspaces(workspaces, readRecents(RECENT_WORKSPACES_KEY), 6) : [];

  // Only the initial boot uses the full empty hero — never swap the whole shell
  // away mid-session when switching org/workspace (that was the flicker).
  if (!booted) {
    return (
      <div className="app-shell surface-grid">
        <header className="chrome">
          <div className="topbar">{brandLink}</div>
        </header>
        {error && !isRateLimitedMessage(error) ? <div className="error-banner">{error}</div> : null}
        <div className="hero-empty">
          <div>
            <img className="hero-logo" src="/logo.svg" alt="" width={48} height={48} />
            <h1>Mockora</h1>
            <p className="muted">Preparing your mock studio…</p>
          </div>
        </div>
      </div>
    );
  }

  // Bare `/` — chooser. Do not open a remembered org until the user picks one.
  if (atHome) {
    return (
      <div className="app-shell surface-grid">
        <header className="chrome">
          <div className="topbar">
            {brandLink}
            <div className="context-actions home-actions">
              <button className="btn ghost sm" onClick={() => void onCreateOrg()} disabled={busy}>
                + org
              </button>
              <button
                className="btn cta sm"
                onClick={() => void onCreateWorkspace()}
                disabled={busy || !selectedOrgId}
                title={selectedOrgId ? undefined : 'Select an organization first'}
              >
                + workspace
              </button>
              <div className="chrome-menu" ref={chromeMenuRef}>
                <button
                  type="button"
                  className="btn ghost chrome-menu-trigger"
                  aria-label="More settings"
                  aria-expanded={chromeMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setChromeMenuOpen((v) => !v)}
                >
                  ⋯
                </button>
                {chromeMenuOpen ? (
                  <div className="chrome-menu-panel" role="menu">
                    <div className="chrome-menu-section">
                      <ThemeAppearance />
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </header>
        {error && !isRateLimitedMessage(error) ? <div className="error-banner">{error}</div> : null}
        {homeView === 'workspaces' ? (
          <WorkspacesBrowser
            organizations={organizations}
            initialOrgId={null}
            disabled={busy || switching}
            onOpen={(id) => void onSelectWorkspace(id)}
            onBack={() => writePath('/', 'push')}
          />
        ) : (
        <div className="home-chooser">
          <div className="home-chooser-intro">
            <img className="hero-logo" src="/logo.svg" alt="" width={40} height={40} />
            <h1 className="home-brand">Mockora</h1>
            <p className="muted">Pick an organization workspace to open the studio.</p>
          </div>
          {lastWorkspace ? (
            <button
              className="home-resume"
              onClick={() => void onSelectWorkspace(lastWorkspace.id)}
              disabled={busy || switching}
            >
              <span className="home-resume-label">Resume</span>
              <span className="home-resume-target">
                {lastOrg ? `${lastOrg.name} · ` : ''}
                {lastWorkspace.name}
              </span>
            </button>
          ) : null}
          {organizations.length === 0 ? (
            <p className="muted">No organizations yet. Create one to get started.</p>
          ) : (
            <section className="home-org" aria-labelledby="home-recent-title">
              <div className="home-section-head">
                <h2 className="home-org-name" id="home-recent-title">
                  Recent workspaces
                </h2>
                <button type="button" className="home-view-all" onClick={() => writePath('/?view=workspaces', 'push')}>
                  View all workspaces{workspaces.length ? ` (${workspaces.length})` : ''}
                </button>
              </div>
              {homeRecents.length === 0 ? (
                <p className="muted home-org-empty">No workspaces yet. Create one with + workspace.</p>
              ) : (
                <ul className="home-ws-list">
                  {homeRecents.map((ws) => (
                    <li key={ws.id}>
                      <button
                        className="home-ws-btn"
                        onClick={() => void onSelectWorkspace(ws.id)}
                        disabled={busy || switching}
                      >
                        <span className="home-ws-name">{ws.name}</span>
                        <span className="home-ws-meta">
                          {[organizations.find((o) => o.id === ws.organizationId)?.name, ws.department].filter(Boolean).join(' · ')}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
        )}
      </div>
    );
  }

  return (
    <div className="app-shell studio-shell surface-grid">
      <header className="chrome">
        <div className="topbar">
          <div className="chrome-left">
            {brandLink}
            {chromeNav}
          </div>
          <div className="workspace-rail-toggle">
            <button
              type="button"
              className="btn ghost sm"
              aria-pressed={!sidebarCollapsed}
              onClick={sidebar.toggle}
            >
              {sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              aria-pressed={!logsCollapsed}
              onClick={() => setLogsCollapsed((v) => !v)}
            >
              {logsCollapsed ? 'Show logs' : 'Hide logs'}
            </button>
          </div>
          {runtimeControls}
        </div>
      </header>

      {error && !isRateLimitedMessage(error) ? <div className="error-banner">{error}</div> : null}

      <div
        className={`workspace workspace-v2${switching ? ' is-switching' : ''}${
          sidebarCollapsed ? ' sidebar-collapsed' : ''
        }${logsCollapsed ? ' logs-collapsed' : ''}`}
        style={{ '--sidebar-w': `${sidebar.width}px`, '--logs-w': `${rightPanel.width}px` } as CSSProperties}
        aria-busy={switching || undefined}
      >
        <SidebarResizer
          width={sidebar.width}
          collapsed={sidebarCollapsed}
          onWidth={sidebar.setWidth}
          onToggle={sidebar.toggle}
          onReset={sidebar.reset}
        />
        {logsCollapsed ? null : (
          <div className="right-resizer">
            <Splitter
              className="right-resize-handle splitter-handle"
              orientation="vertical"
              invert
              label="Resize right panel"
              value={rightPanel.width}
              min={rightPanel.min}
              max={rightPanel.max}
              onChange={rightPanel.setWidth}
              onReset={rightPanel.reset}
            />
          </div>
        )}
        <EnvSidebar
          environments={environments}
          statuses={statuses}
          selectedEnvId={selectedEnvId}
          selectedRouteId={selectedRouteId}
          selectedProtocol={
            tab === 'graphql' || tab === 'soap' || tab === 'grpc' ? tab : null
          }
          selectedProtocolItemId={selectedProtocolItemId}
          selectedWorkspace={selectedWorkspace}
          selectedEnv={selectedEnv}
          onSelectEnv={setSelectedEnvId}
          onSelectRoute={(id) => {
            setSelectedRouteId(id);
            setSelectedProtocolItemId(null);
            setTab('route');
          }}
          onSelectProtocol={(kind, itemId) =>
            openProtocol(kind, { itemId: itemId ?? null })
          }
          onAddRoute={(kind) => void onAddRoute(kind)}
          onAddProtocol={onAddProtocol}
          onAddFolder={() => void onAddFolder()}
          onDeleteFolder={(id) => void onDeleteFolder(id)}
          onRenameFolder={(envId, folderId, name) => void onRenameFolder(envId, folderId, name)}
          canEdit={canEditEnv}
          onReorderFolders={(envId, ids) => void onReorderFolders(envId, ids)}
          onDeleteEnv={(id) => void onDeleteEnv(id)}
          onRenameEnv={(id, name) => void onRenameEnv(id, name)}
          onReorderEnvs={(ids) => void onReorderEnvs(ids)}
          onDuplicateRoute={(id, target) => void onDuplicateRoute(id, target)}
          onToggleRoute={(id) => void onToggleRoute(id)}
          onDeleteRoute={(id) => void onDeleteRoute(id)}
          onCopyRoutePath={onCopyRoutePath}
          onCopyRouteCurl={onCopyRouteCurl}
          onCreateEnvironment={() => void onCreateEnvironment()}
          createEnvDisabled={busy || !selectedWorkspaceId || authRole === 'viewer'}
          createEnvHint={authRole === 'viewer' ? 'Viewers cannot create environments' : undefined}
          onShare={setShareTarget}
          onCopyLink={onCopyTreeLink}
          linkedFolderId={
            urlLoc.folderId && urlLoc.envId === selectedEnvId && !selectedRouteId
              ? urlLoc.folderId
              : null
          }
          onOpenSearchHit={(hit) => {
            setSelectedEnvId(hit.environmentId);
            setSelectedRouteId(hit.routeId);
            setTab('route');
          }}
        />

        <main className="editor">
          {settingsSection ? (
            <SettingsView
              section={settingsSection}
              onSection={(section) => openSettings(section)}
              onClose={closeSettings}
              role={authRole}
              authRequired={authRequired}
              tokensEnabled={tokensEnabled}
              sharingEnabled={sharingEnabled}
              desktopMode={isDesktop}
              user={authUser}
              organizations={organizations}
              workspaces={workspaces}
              environments={environments}
              selectedWorkspaceId={selectedWorkspaceId}
              selectedEnvId={selectedEnvId}
              onToast={panelToast}
            />
          ) : !environments.length ? (
            <div className="workspace-empty-inline">
              <p className="muted">
                {switching
                  ? `Loading ${selectedWorkspace?.name ?? 'workspace'}…`
                  : selectedWorkspace
                    ? `No environments in ${selectedWorkspace.name}.`
                    : 'No environments yet.'}
              </p>
              {!switching ? (
                <button
                  className="btn cta"
                  onClick={() => void onCreateEnvironment()}
                  disabled={busy || !selectedWorkspaceId}
                >
                  Create environment
                </button>
              ) : null}
            </div>
          ) : selectedEnv ? (
            <>
              <div className="tabs">
                {(() => {
                  const protocols =
                    selectedEnv.protocols ?? createDefaultProtocols();
                  const tabs: Array<[StudioTab, string]> = [
                    ['route', 'REST'],
                    ...(protocols.graphql.enabled
                      ? ([['graphql', 'GraphQL']] as Array<[StudioTab, string]>)
                      : []),
                    ...(protocols.soap.enabled
                      ? ([['soap', 'SOAP']] as Array<[StudioTab, string]>)
                      : []),
                    ...(protocols.grpc.enabled
                      ? ([['grpc', 'gRPC']] as Array<[StudioTab, string]>)
                      : []),
                    ['data', 'Data'],
                    ['callbacks', 'Callbacks'],
                    ['settings', 'Settings'],
                    ['import', 'Import']
                  ];
                  return tabs.map(([id, label]) => (
                    <button
                      key={id}
                      className={`tab ${tab === id ? 'active' : ''}`}
                      onClick={() => {
                        if (id === 'graphql' || id === 'soap' || id === 'grpc') {
                          openProtocol(id);
                        } else {
                          setSelectedProtocolItemId(null);
                          setTab(id);
                        }
                      }}
                    >
                      {label}
                    </button>
                  ));
                })()}
              </div>

              {readOnly && selectedEnv ? (
                <p className="muted view-only-note" role="note" data-testid="view-only">
                  {VIEW_ONLY_NOTE}
                </p>
              ) : null}

              {tab === 'route' && draftRoute && draftResponse ? (
                <div className="stack-gap">
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <h1 className="section-title route-heading">
                      <span className={`method-chip ${draftRoute.method.toLowerCase()}`}>
                        {draftRoute.method}
                      </span>
                      <span className="title-path">{draftRoute.path}</span>
                    </h1>
                    <div className="row">
                      <button
                        className="btn ghost"
                        disabled={!selectedEnv}
                        title="Copy a curl command for this route (gateway URL)"
                        onClick={() => {
                          if (!selectedEnv) return;
                          const url = joinUrl(
                            `${studioOrigin()}${gatewayPath(selectedEnv.id)}`,
                            fillTryItPath(draftRoute.path, sampleParamValues(pathParams(draftRoute.path), draftRoute.requestSample)).path,
                            selectedEnv.endpointPrefix
                          );
                          const curl = buildCurlCommand({
                            method: draftRoute.method,
                            url,
                            auth: Boolean(getStoredApiKey())
                          });
                          void navigator.clipboard.writeText(curl).then(
                            () => ok('curl copied', url),
                            () => fail('Could not copy curl')
                          );
                        }}
                      >
                        Copy curl
                      </button>
                      <button
                        className="btn danger"
                        onClick={() => void onDeleteRoute()}
                        disabled={busy || readOnly}
                      >
                        Delete
                      </button>
                      <button className="btn primary" onClick={onSaveRoute} disabled={busy || readOnly}>
                        Save route
                      </button>
                    </div>
                  </div>

                  {/* U3: view-only access turns the editor off (Try it stays usable) */}
                  <fieldset className="plain-fieldset" disabled={readOnly} aria-label="Route editor">
                  <div className="grid-3">
                    <div className="field">
                      <label>Method</label>
                      <Select
                        value={draftRoute.method}
                        onChange={(e) =>
                          setDraftRoute({
                            ...draftRoute,
                            method: e.target.value as HttpMethod,
                            type:
                              e.target.value === 'WS'
                                ? 'ws'
                                : draftRoute.type === 'crud'
                                  ? 'crud'
                                  : 'http'
                          })
                        }
                      >
                        {METHODS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="field">
                      <label htmlFor="route-path-input">Path</label>
                      {(() => {
                        // RP-1: checked as you type; the server's message wins after a save
                        const problem = pathError ?? routePathProblem(draftRoute.path);
                        return (
                          <>
                            <input
                              id="route-path-input"
                              value={draftRoute.path}
                              aria-invalid={problem ? true : undefined}
                              aria-describedby={problem ? 'route-path-problem' : undefined}
                              onChange={(e) => {
                                setPathError(null);
                                setDraftRoute({ ...draftRoute, path: e.target.value });
                              }}
                            />
                            {problem ? (
                              <p id="route-path-problem" role="alert" className="field-error small">
                                {problem}
                              </p>
                            ) : null}
                          </>
                        );
                      })()}
                    </div>
                    <div className="field">
                      <label>Type</label>
                      <Select
                        value={draftRoute.type}
                        onChange={(e) =>
                          setDraftRoute({
                            ...draftRoute,
                            type: e.target.value as RouteDefinition['type']
                          })
                        }
                      >
                        <option value="http">http</option>
                        <option value="crud">crud</option>
                        <option value="ws">ws</option>
                      </Select>
                    </div>
                  </div>
                  <div className="grid-2">
                    <div className="field">
                      <label>Folder</label>
                      <Select
                        value={draftRoute.folderId ?? ''}
                        onChange={(e) =>
                          setDraftRoute({
                            ...draftRoute,
                            folderId: e.target.value || null
                          })
                        }
                      >
                        <option value="">Ungrouped</option>
                        {(selectedEnv.folders ?? []).map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}
                          </option>
                        ))}
                      </Select>
                    </div>
                    {draftRoute.type === 'ws' ? (
                      <div className="field">
                        <label>WS streaming interval ms</label>
                        <input
                          type="number"
                          min={0}
                          value={draftRoute.wsStreamingIntervalMs ?? 0}
                          onChange={(e) =>
                            setDraftRoute({
                              ...draftRoute,
                              wsStreamingIntervalMs: Number(e.target.value) || 0
                            })
                          }
                          title="0 = no automatic streaming frames"
                        />
                      </div>
                    ) : (
                      <div className="field">
                        <label>Documentation</label>
                        <input
                          value={draftRoute.documentation ?? ''}
                          onChange={(e) =>
                            setDraftRoute({
                              ...draftRoute,
                              documentation: e.target.value
                            })
                          }
                          placeholder="Short description for this route"
                        />
                      </div>
                    )}
                  </div>
                  {draftRoute.type === 'ws' ? (
                    <div className="field">
                      <label>Documentation</label>
                      <input
                        value={draftRoute.documentation ?? ''}
                        onChange={(e) =>
                          setDraftRoute({
                            ...draftRoute,
                            documentation: e.target.value
                          })
                        }
                        placeholder="Short description for this route"
                      />
                    </div>
                  ) : null}

                  <div className="responses-bar">
                    <div className="row">
                      {draftRoute.responses.map((r) => (
                        <button
                          key={r.id}
                          className={`chip ${r.id === draftResponse.id ? 'active' : ''}`}
                          onClick={() => setSelectedResponseId(r.id)}
                        >
                          {r.label || 'Response'}
                          {r.isDefault ? ' ★' : ''}
                        </button>
                      ))}
                    </div>
                    <div className="row">
                      <button
                        className="btn"
                        onClick={() => {
                          const resp = createDefaultResponse({
                            label: `Response ${draftRoute.responses.length + 1}`,
                            isDefault: false
                          });
                          setDraftRoute({
                            ...draftRoute,
                            responses: [...draftRoute.responses, resp]
                          });
                          setSelectedResponseId(resp.id);
                        }}
                      >
                        + response
                      </button>
                      <button
                        className="btn danger"
                        disabled={draftRoute.responses.length <= 1}
                        title={
                          draftRoute.responses.length <= 1
                            ? 'Keep at least one response'
                            : `Delete “${draftResponse.label || 'Response'}”`
                        }
                        onClick={() => {
                          if (draftRoute.responses.length <= 1) return;
                          const remaining = draftRoute.responses.filter(
                            (r) => r.id !== draftResponse.id
                          );
                          const next =
                            draftResponse.isDefault && !remaining.some((r) => r.isDefault)
                              ? remaining.map((r, i) =>
                                  i === 0 ? { ...r, isDefault: true } : r
                                )
                              : remaining;
                          setDraftRoute({ ...draftRoute, responses: next });
                          setSelectedResponseId(next[0]?.id ?? null);
                        }}
                      >
                        Delete response
                      </button>
                    </div>
                  </div>

                  {draftRoute.type === 'http' || draftRoute.type === 'crud' ? (
                    <div className="grid-3">
                      <div className="field">
                        <label>Response order</label>
                        <Select
                          value={draftRoute.responseMode ?? 'rules'}
                          onChange={(e) =>
                            setDraftRoute({
                              ...draftRoute,
                              responseMode: e.target.value as RouteResponseMode
                            })
                          }
                        >
                          <option value="rules">Rules (first match, then default)</option>
                          <option value="sequential">Sequential</option>
                          <option value="random">Random</option>
                        </Select>
                      </div>
                      {draftRoute.responseMode === 'sequential' ? (
                        <div className="field">
                          <label>After the last response</label>
                          <Select
                            value={draftRoute.sequenceEnd ?? 'loop'}
                            onChange={(e) =>
                              setDraftRoute({
                                ...draftRoute,
                                sequenceEnd: e.target.value as SequenceEnd
                              })
                            }
                          >
                            <option value="loop">Loop</option>
                            <option value="stick-on-last">Stick on last</option>
                            <option value="404">404 sequence_exhausted</option>
                          </Select>
                        </div>
                      ) : null}
                      {draftRoute.responseMode === 'random' ? (
                        <div className="field">
                          <label>Random seed (optional)</label>
                          <input
                            value={draftRoute.randomSeed ?? ''}
                            onChange={(e) =>
                              setDraftRoute({
                                ...draftRoute,
                                randomSeed:
                                  e.target.value === '' ? undefined : e.target.value
                              })
                            }
                          />
                        </div>
                      ) : null}
                      <ScenarioStatePanel
                        view={scenarioView}
                        routeId={draftRoute.id}
                        canReset={canResetScenarios(authRole)}
                        onRefresh={() => void loadScenarios()}
                        onReset={(name) => void onResetScenarios(name)}
                      />
                    </div>
                  ) : null}

                  <div
                    className={
                      draftResponse.mode === 'script' ||
                      draftResponse.mode === 'forward-mutate'
                        ? 'grid-2'
                        : 'grid-3'
                    }
                  >
                    <div className="field">
                      <label>Label</label>
                      <input
                        value={draftResponse.label}
                        onChange={(e) => patchResponse({ label: e.target.value })}
                      />
                    </div>
                    {draftResponse.mode === 'script' ||
                    draftResponse.mode === 'forward-mutate' ? null : (
                      <div className="field">
                        <label>Status</label>
                        <input
                          type="number"
                          value={draftResponse.statusCode}
                          onChange={(e) =>
                            patchResponse({ statusCode: Number(e.target.value) })
                          }
                        />
                      </div>
                    )}
                    <div className="field">
                      <label>Latency ms</label>
                      <input
                        type="number"
                        value={draftResponse.latencyMs}
                        onChange={(e) =>
                          patchResponse({ latencyMs: Number(e.target.value) })
                        }
                      />
                    </div>
                  </div>

                  <div className="grid-2">
                    <div className="field">
                      <FieldLabel
                        tip={
                          draftResponse.mode === 'script'
                            ? 'The handler sets status, headers and body (default 200, Content-Type from the body). Saving drops the static status, headers and body.'
                            : draftResponse.mode === 'forward-mutate'
                              ? 'The mutate handler sets the status, headers and body the client sees, after the upstream call. Saving drops the static status, headers and body.'
                              : undefined
                        }
                        tipLabel="response mode"
                      >
                        Mode
                      </FieldLabel>
                      <Select
                        value={draftResponse.mode}
                        onChange={(e) => {
                          const mode = e.target.value as ResponseMode;
                          const patch: Partial<RouteResponse> = { mode };
                          // Always ensure an editable script body when entering
                          // these modes — empty `{ source: '' }` used to leave
                          // the Handler panel blank.
                          if (mode === 'script') {
                            patch.script = {
                              source:
                                draftResponse.script?.source?.trim() ||
                                DEFAULT_SCRIPT_TEMPLATE
                            };
                          }
                          if (mode === 'sse' && !draftResponse.sse) {
                            patch.sse = createDefaultSseConfig();
                          }
                          if (mode === 'forward-mutate') {
                            const existing = draftResponse.forwardMutate;
                            patch.forwardMutate = {
                              originBaseUrl:
                                existing?.originBaseUrl ?? 'https://example.com',
                              forwardHeaders: existing?.forwardHeaders ?? true,
                              script: {
                                source:
                                  existing?.script?.source?.trim() ||
                                  DEFAULT_FORWARD_MUTATE_TEMPLATE
                              },
                              faults: existing?.faults ?? {}
                            };
                          }
                          patchResponse(patch);
                        }}
                      >
                        <option value="static">Static + templating</option>
                        <option value="script">Lambda script</option>
                        <option value="forward-mutate">Forward + mutate</option>
                        <option value="file">File</option>
                        <option value="crud">CRUD bucket</option>
                        <option value="sse">Server-sent events</option>
                      </Select>
                    </div>
                    <div className="field">
                      <label>Default response</label>
                      <Select
                        value={draftResponse.isDefault ? 'yes' : 'no'}
                        onChange={(e) =>
                          patchResponse({ isDefault: e.target.value === 'yes' })
                        }
                      >
                        <option value="yes">Yes</option>
                        <option value="no">No</option>
                      </Select>
                    </div>
                  </div>

                  {draftResponse.mode === 'script' ||
                  draftResponse.mode === 'forward-mutate' ||
                  draftResponse.mode === 'static' ? null : (
                    <div className="field">
                      <label>Headers</label>
                      {renderHeadersEditor(draftResponse)}
                    </div>
                  )}

                  {draftResponse.mode === 'static' ? (
                    <div className="field">
                      <ResponseBodyEditor
                        key={`body-${draftResponse.id}`}
                        body={draftResponse.body}
                        bodyFormat={normalizeBodyFormat(
                          draftResponse.bodyFormat,
                          draftResponse.headers
                        )}
                        headers={draftResponse.headers}
                        onChange={patchResponse}
                        Editor={CodeEditor}
                        headersEditor={renderHeadersEditor(draftResponse)}
                        hint={
                          <>
                            Handlebars: {'{{now}}'}, {'{{uuid}}'}, {'{{faker "email"}}'},{' '}
                            {'{{queryParam "x"}}'}, {'{{data "users"}}'}. The body is sent
                            exactly as written; the format only changes how it is edited.
                          </>
                        }
                      />
                    </div>
                  ) : null}

                  {draftResponse.mode === 'script' ? (
                    <div className="field" data-script-editor>
                      <FieldLabel tip="Sandboxed: no Node APIs or network. Red squiggles flag syntax errors, and Save rejects invalid syntax.">Lambda handler</FieldLabel>
                      <CodeEditor
                        key={`script-${draftResponse.id}`}
                        language="javascript"
                        diagnostics
                        height={220}
                        value={
                          draftResponse.script?.source?.trim()
                            ? draftResponse.script.source
                            : DEFAULT_SCRIPT_TEMPLATE
                        }
                        onChange={(value) =>
                          patchResponse({ script: { source: value } })
                        }
                      />
                    </div>
                  ) : null}

                  {draftResponse.mode === 'forward-mutate' ? (
                    <>
                      <div className="field">
                        <label>Origin base URL</label>
                        <input
                          value={draftResponse.forwardMutate?.originBaseUrl ?? ''}
                          onChange={(e) =>
                            patchResponse({
                              forwardMutate: {
                                ...draftResponse.forwardMutate!,
                                originBaseUrl: e.target.value
                              }
                            })
                          }
                        />
                      </div>
                      <div className="grid-3">
                        <div className="field">
                          <label>Fault delay ms</label>
                          <input
                            type="number"
                            value={draftResponse.forwardMutate?.faults?.delayMs ?? 0}
                            onChange={(e) =>
                              patchResponse({
                                forwardMutate: {
                                  ...draftResponse.forwardMutate!,
                                  faults: {
                                    ...draftResponse.forwardMutate?.faults,
                                    delayMs: Number(e.target.value)
                                  }
                                }
                              })
                            }
                          />
                        </div>
                        <div className="field">
                          <label>Fault timeout ms</label>
                          <input
                            type="number"
                            value={draftResponse.forwardMutate?.faults?.timeoutMs ?? 0}
                            onChange={(e) =>
                              patchResponse({
                                forwardMutate: {
                                  ...draftResponse.forwardMutate!,
                                  faults: {
                                    ...draftResponse.forwardMutate?.faults,
                                    timeoutMs: Number(e.target.value)
                                  }
                                }
                              })
                            }
                          />
                        </div>
                        <div className="field">
                          <label>Drop connection</label>
                          <Select
                            value={
                              draftResponse.forwardMutate?.faults?.dropConnection
                                ? 'yes'
                                : 'no'
                            }
                            onChange={(e) =>
                              patchResponse({
                                forwardMutate: {
                                  ...draftResponse.forwardMutate!,
                                  faults: {
                                    ...draftResponse.forwardMutate?.faults,
                                    dropConnection: e.target.value === 'yes'
                                  }
                                }
                              })
                            }
                          >
                            <option value="no">No</option>
                            <option value="yes">Yes</option>
                          </Select>
                        </div>
                      </div>
                      <div className="field">
                        <FieldLabel tip="Sandboxed: no Node APIs or network. Red squiggles flag syntax errors, and Save rejects invalid syntax.">Mutation handler</FieldLabel>
                        <CodeEditor
                          key={`forward-script-${draftResponse.id}`}
                          language="javascript"
                          diagnostics
                          height={220}
                          value={draftResponse.forwardMutate?.script.source ?? ''}
                          onChange={(value) =>
                            patchResponse({
                              forwardMutate: {
                                ...draftResponse.forwardMutate!,
                                script: { source: value }
                              }
                            })
                          }
                        />
                      </div>
                    </>
                  ) : null}

                  {draftRoute.type === 'http' || draftRoute.type === 'crud' ? (
                    <div className="grid-3">
                      <div className="field">
                        <label>Scenario (optional)</label>
                        <input
                          value={draftResponse.scenario?.name ?? ''}
                          placeholder="e.g. checkout"
                          onChange={(e) => {
                            const name = e.target.value;
                            patchResponse({
                              scenario: name
                                ? { ...draftResponse.scenario, name }
                                : undefined
                            });
                          }}
                        />
                      </div>
                      {draftResponse.scenario ? (
                        <>
                          <div className="field">
                            <label>Only in state</label>
                            <input
                              value={draftResponse.scenario.requiredState ?? ''}
                              placeholder="Started (empty = any)"
                              onChange={(e) =>
                                patchResponse({
                                  scenario: {
                                    ...draftResponse.scenario!,
                                    requiredState: e.target.value || undefined
                                  }
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label>Then move to state</label>
                            <input
                              value={draftResponse.scenario.newState ?? ''}
                              placeholder="(unchanged)"
                              onChange={(e) =>
                                patchResponse({
                                  scenario: {
                                    ...draftResponse.scenario!,
                                    newState: e.target.value || undefined
                                  }
                                })
                              }
                            />
                          </div>
                        </>
                      ) : null}
                    </div>
                  ) : null}

                  {draftResponse.mode === 'sse' ? (
                    <div className="field">
                      <FieldLabel
                        tipLabel="SSE stream"
                        tip={
                          <>
                            JSON with source, events[{'{'}event, data, id, delayMs{'}'}], afterLast,
                            dropAfter and jitterMs. Events without an id are sent as id
                            &lt;epoch&gt;.&lt;index&gt;; a Last-Event-ID from another session restarts
                            at 0 after a mockora-reset event. With source &quot;script&quot;, the
                            handler calls context.send(event) and context.end().
                          </>
                        }
                      >
                        SSE stream (JSON)
                      </FieldLabel>
                      <textarea
                        key={`sse-${draftResponse.id}`}
                        rows={10}
                        defaultValue={JSON.stringify(
                          draftResponse.sse ?? createDefaultSseConfig(),
                          null,
                          2
                        )}
                        onBlur={(e) => {
                          try {
                            patchResponse({
                              sse: createDefaultSseConfig(JSON.parse(e.target.value))
                            });
                          } catch {
                            fail('SSE stream is not valid JSON');
                          }
                        }}
                      />
                    </div>
                  ) : null}

                  {draftResponse.mode === 'file' ? (
                    <div className="field">
                      <label>File path on server</label>
                      <input
                        value={draftResponse.filePath ?? ''}
                        onChange={(e) => patchResponse({ filePath: e.target.value })}
                      />
                    </div>
                  ) : null}

                  {draftResponse.mode === 'crud' || draftRoute.type === 'crud' ? (
                    <div className="field">
                      <label>Databucket id</label>
                      <Select
                        value={draftResponse.databucketId ?? ''}
                        onChange={(e) =>
                          patchResponse({ databucketId: e.target.value })
                        }
                      >
                        {selectedEnv.data.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name} ({d.id})
                          </option>
                        ))}
                      </Select>
                    </div>
                  ) : null}

                  <RuleBuilder
                    rules={draftResponse.rules}
                    rulesOperator={draftResponse.rulesOperator}
                    onChange={({ rules, rulesOperator }) =>
                      patchResponse({ rules, rulesOperator })
                    }
                  />


                  </fieldset>
                  <TryItPanel
                    baseUrl={selectedStatus?.baseUrl}
                    gatewayBaseUrl={
                      selectedEnv
                        ? `${typeof window !== 'undefined' ? window.location.origin : ''}${gatewayPath(selectedEnv.id)}`
                        : undefined
                    }
                    method={draftRoute.method}
                    path={draftRoute.path}
                    endpointPrefix={selectedEnv?.endpointPrefix}
                    running={Boolean(selectedStatus?.running)}
                    routeId={draftRoute.id}
                    requestSample={draftRoute.requestSample}
                  />
                </div>
              ) : null}

              {tab === 'route' && !(draftRoute && draftResponse)
                ? (() => {
                    const protocols =
                      selectedEnv.protocols ?? createDefaultProtocols();
                    const freshEnv =
                      selectedEnv.routes.length === 0 &&
                      !protocols.graphql.enabled &&
                      !protocols.soap.enabled &&
                      !protocols.grpc.enabled;
                    if (freshEnv) {
                      return (
                        <div className="panel-empty fade-in mock-chooser">
                          <p className="panel-empty-title">
                            What do you want to mock?
                          </p>
                          <p className="muted">
                            Pick a type to start. Add more routes or operations
                            anytime with + Add in the sidebar.
                          </p>
                          <div className="mock-chooser-grid">
                            <button
                              type="button"
                              className="btn primary"
                              onClick={() => void onAddRoute('http')}
                              disabled={busy || readOnly}
                            >
                              REST
                            </button>
                            <button
                              type="button"
                              className="btn ghost"
                              onClick={() => onAddProtocol('graphql')}
                              disabled={busy}
                            >
                              GraphQL
                            </button>
                            <button
                              type="button"
                              className="btn ghost"
                              onClick={() => onAddProtocol('soap')}
                              disabled={busy}
                            >
                              SOAP
                            </button>
                            <button
                              type="button"
                              className="btn ghost"
                              onClick={() => onAddProtocol('grpc')}
                              disabled={busy}
                            >
                              gRPC
                            </button>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div className="panel-empty fade-in">
                        <p className="panel-empty-title">No REST route selected</p>
                        <p className="muted">
                          Pick a route in the sidebar, or add another REST mock.
                        </p>
                        <button
                          className="btn primary"
                          onClick={() => void onAddRoute('http')}
                          disabled={busy || readOnly}
                        >
                          Add REST route
                        </button>
                      </div>
                    );
                  })()
                : null}

              {tab === 'graphql' || tab === 'soap' || tab === 'grpc'
                ? (() => {
                    const protocols =
                      selectedEnv.protocols ?? createDefaultProtocols();
                    return (
                      <ProtocolWorkspace
                        kind={tab}
                        env={selectedEnv}
                        protocols={protocols}
                        busy={busy}
                        baseUrl={selectedStatus?.baseUrl}
                        grpcPort={selectedStatus?.grpcPort}
                        running={Boolean(selectedStatus?.running)}
                        selectedItemId={selectedProtocolItemId}
                        onSelectItem={setSelectedProtocolItemId}
                        onChange={(next) => patchEnv({ protocols: next })}
                        onSave={() => void onSaveSettings()}
                        onEnable={() => openProtocol(tab, { enable: true })}
                        onAddItem={() => onAddProtocol(tab)}
                      />
                    );
                  })()
                : null}

              {tab === 'data' ? (
                <div className="stack-gap">
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <h1 className="section-title">Data buckets</h1>
                    <button
                      className="btn primary"
                      disabled={busy || readOnly}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          const next = await saveData(selectedEnv.id, selectedEnv.data);
                          setEnvironments((prev) =>
                            prev.map((e) => (e.id === next.id ? next : e))
                          );
                          ok('Data buckets saved');
                        } catch (err) {
                          fail(err instanceof Error ? err.message : 'Save failed');
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Save data
                    </button>
                  </div>
                  {selectedEnv.data.map((bucket, idx) => (
                    <div key={bucket.id} className="card-block">
                      <div className="grid-2">
                        <div className="field">
                          <label>Name</label>
                          <input
                            value={bucket.name}
                            onChange={(e) => {
                              const data = [...selectedEnv.data];
                              data[idx] = { ...bucket, name: e.target.value };
                              patchEnv({ data });
                            }}
                          />
                        </div>
                        <div className="field">
                          <label>Id</label>
                          <input value={bucket.id} disabled />
                        </div>
                      </div>
                      <div className="field">
                        <label>Documentation</label>
                        <textarea
                          style={{ minHeight: 72 }}
                          value={bucket.documentation ?? ''}
                          onChange={(e) => {
                            const data = [...selectedEnv.data];
                            data[idx] = {
                              ...bucket,
                              documentation: e.target.value
                            };
                            patchEnv({ data });
                          }}
                        />
                      </div>
                      <div className="field">
                        <label>JSON value</label>
                        <textarea
                          style={{ minHeight: 160 }}
                          value={bucket.value}
                          onChange={(e) => {
                            const data = [...selectedEnv.data];
                            data[idx] = { ...bucket, value: e.target.value };
                            patchEnv({ data });
                          }}
                        />
                      </div>
                    </div>
                  ))}
                  <button
                    className="btn"
                    onClick={() =>
                      patchEnv({
                        data: [
                          ...selectedEnv.data,
                          {
                            id: crypto.randomUUID().slice(0, 8),
                            name: 'new-bucket',
                            value: '[]',
                            documentation: ''
                          }
                        ]
                      })
                    }
                  >
                    + bucket
                  </button>
                </div>
              ) : null}

              {tab === 'callbacks' ? (
                <div className="stack-gap">
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <h1 className="section-title">
                      Callbacks / webhooks
                      <InfoTip label="callbacks">Fired after a matched HTTP route responds (best-effort).</InfoTip>
                    </h1>
                    <button
                      className="btn primary"
                      disabled={busy || readOnly}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          const next = await saveCallbacks(
                            selectedEnv.id,
                            selectedEnv.callbacks
                          );
                          setEnvironments((prev) =>
                            prev.map((e) => (e.id === next.id ? next : e))
                          );
                          ok('Callbacks saved');
                        } catch (err) {
                          fail(err instanceof Error ? err.message : 'Save failed');
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Save callbacks
                    </button>
                  </div>
                  {selectedEnv.callbacks.map((cb, idx) => (
                    <div key={cb.id} className="card-block">
                      <div className="grid-3">
                        <div className="field">
                          <label>Name</label>
                          <input
                            value={cb.name}
                            onChange={(e) => {
                              const callbacks = [...selectedEnv.callbacks];
                              callbacks[idx] = { ...cb, name: e.target.value };
                              patchEnv({ callbacks });
                            }}
                          />
                        </div>
                        <div className="field">
                          <label>Method</label>
                          <Select
                            value={cb.method}
                            onChange={(e) => {
                              const callbacks = [...selectedEnv.callbacks];
                              callbacks[idx] = {
                                ...cb,
                                method: e.target.value as HttpMethod
                              };
                              patchEnv({ callbacks });
                            }}
                          >
                            {METHODS.filter((m) => m !== 'WS').map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </Select>
                        </div>
                        <div className="field">
                          <label>Delay ms</label>
                          <input
                            type="number"
                            value={cb.delayMs}
                            onChange={(e) => {
                              const callbacks = [...selectedEnv.callbacks];
                              callbacks[idx] = {
                                ...cb,
                                delayMs: Number(e.target.value)
                              };
                              patchEnv({ callbacks });
                            }}
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label>URI</label>
                        <input
                          value={cb.uri}
                          onChange={(e) => {
                            const callbacks = [...selectedEnv.callbacks];
                            callbacks[idx] = { ...cb, uri: e.target.value };
                            patchEnv({ callbacks });
                          }}
                        />
                      </div>
                      <div className="field">
                        <label>Body</label>
                        <textarea
                          value={cb.body}
                          onChange={(e) => {
                            const callbacks = [...selectedEnv.callbacks];
                            callbacks[idx] = { ...cb, body: e.target.value };
                            patchEnv({ callbacks });
                          }}
                        />
                      </div>
                    </div>
                  ))}
                  <button
                    className="btn"
                    onClick={() =>
                      patchEnv({
                        callbacks: [
                          ...selectedEnv.callbacks,
                          {
                            id: crypto.randomUUID(),
                            name: 'webhook',
                            method: 'POST',
                            uri: 'https://example.com/hook',
                            headers: [
                              { key: 'Content-Type', value: 'application/json' }
                            ],
                            body: '{"event":"mockora","at":"{{now}}"}',
                            delayMs: 0,
                            enabled: true
                          }
                        ]
                      })
                    }
                  >
                    + callback
                  </button>
                </div>
              ) : null}

              {tab === 'settings' ? (
                <div className="stack-gap">
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <h1 className="section-title">Environment settings</h1>
                    <button className="btn primary" onClick={onSaveSettings} disabled={busy || readOnly}>
                      Save settings
                    </button>
                  </div>
                  <div className="grid-3">
                    <div className="field">
                      <label>Name</label>
                      <input
                        value={selectedEnv.name}
                        onChange={(e) => patchEnv({ name: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>Port</label>
                      <input
                        type="number"
                        value={selectedEnv.port}
                        onChange={(e) =>
                          patchEnv({ port: Number(e.target.value) })
                        }
                      />
                    </div>
                    <div className="field">
                      <label>Hostname</label>
                      <input
                        value={selectedEnv.hostname ?? '0.0.0.0'}
                        onChange={(e) => patchEnv({ hostname: e.target.value })}
                        placeholder="0.0.0.0"
                      />
                    </div>
                  </div>
                  <div className="grid-3">
                    <div className="field">
                      <label>Latency ms</label>
                      <input
                        type="number"
                        value={selectedEnv.latencyMs}
                        onChange={(e) =>
                          patchEnv({ latencyMs: Number(e.target.value) })
                        }
                      />
                    </div>
                    <div className="field">
                      <label>CORS</label>
                      <Select
                        value={selectedEnv.cors ? 'yes' : 'no'}
                        onChange={(e) =>
                          patchEnv({ cors: e.target.value === 'yes' })
                        }
                      >
                        <option value="yes">Yes</option>
                        <option value="no">No</option>
                      </Select>
                    </div>
                    <div className="field">
                      <label>Endpoint prefix</label>
                      <input
                        value={selectedEnv.endpointPrefix}
                        onChange={(e) =>
                          patchEnv({ endpointPrefix: e.target.value })
                        }
                      />
                    </div>
                  </div>

                  <TrafficPanel
                    env={selectedEnv}
                    cassetteCount={cassetteDoc.interactions.length}
                    cassetteBytes={cassetteBytes}
                    serverMode={storeStats?.runtime === 'server'}
                    onPatch={patchEnv}
                    onResetSession={() => void onResetCassetteSession()}
                    onClear={() => void onClearCassette()}
                    onRotateToken={() => void onRotateEnvToken()}
                    onDownload={() => {
                      const blob = new Blob([JSON.stringify(cassetteDoc, null, 2)], {
                        type: 'application/json'
                      });
                      const a = document.createElement('a');
                      a.href = URL.createObjectURL(blob);
                      a.download = `cassette-${selectedEnv.id}.json`;
                      a.click();
                      URL.revokeObjectURL(a.href);
                    }}
                    onUpload={(file) => {
                      void file.text().then(async (text) => {
                        try {
                          const parsed = JSON.parse(text) as CassetteDocument;
                          const next = await putCassette(selectedEnv.id, parsed);
                          setCassetteDoc(next.cassette);
                          setCassetteBytes(next.stats.bytes);
                          ok('Cassette uploaded', 'Replay session reset');
                        } catch (err) {
                          fail(err instanceof Error ? err.message : 'Upload failed');
                        }
                      });
                    }}
                  />

                  <h2 className="section-subtitle">Proxy (unmatched REST, mock mode)</h2>
                  <div className="grid-3">
                    <div className="field">
                      <label>Enabled</label>
                      <Select
                        value={selectedEnv.proxy.enabled ? 'yes' : 'no'}
                        onChange={(e) =>
                          patchEnv({
                            proxy: {
                              ...selectedEnv.proxy,
                              enabled: e.target.value === 'yes'
                            }
                          })
                        }
                      >
                        <option value="no">No</option>
                        <option value="yes">Yes</option>
                      </Select>
                    </div>
                    <div className="field">
                      <label>Upstream base URL</label>
                      <input
                        value={selectedEnv.proxy.upstreamBaseUrl}
                        onChange={(e) =>
                          patchEnv({
                            proxy: {
                              ...selectedEnv.proxy,
                              upstreamBaseUrl: e.target.value
                            }
                          })
                        }
                      />
                    </div>
                    <div className="field">
                      <label>Remove endpoint prefix</label>
                      <Select
                        value={selectedEnv.proxy.removePrefix ? 'yes' : 'no'}
                        onChange={(e) =>
                          patchEnv({
                            proxy: {
                              ...selectedEnv.proxy,
                              removePrefix: e.target.value === 'yes'
                            }
                          })
                        }
                      >
                        <option value="no">No</option>
                        <option value="yes">Yes</option>
                      </Select>
                    </div>
                  </div>

                  <h2 className="section-subtitle">TLS / HTTPS</h2>
                  <div className="grid-2">
                    <div className="field">
                      <label>Enabled</label>
                      <Select
                        value={selectedEnv.tls.enabled ? 'yes' : 'no'}
                        onChange={(e) =>
                          patchEnv({
                            tls: {
                              ...selectedEnv.tls,
                              enabled: e.target.value === 'yes'
                            }
                          })
                        }
                      >
                        <option value="no">No</option>
                        <option value="yes">Yes</option>
                      </Select>
                    </div>
                    <div className="field">
                      <label>Passphrase</label>
                      <input
                        type="password"
                        value={selectedEnv.tls.passphrase ?? ''}
                        onChange={(e) =>
                          patchEnv({
                            tls: {
                              ...selectedEnv.tls,
                              passphrase: e.target.value
                            }
                          })
                        }
                        placeholder="optional"
                        autoComplete="off"
                      />
                    </div>
                    <div className="field">
                      <label>Cert path</label>
                      <input
                        value={selectedEnv.tls.certPath ?? ''}
                        onChange={(e) =>
                          patchEnv({
                            tls: { ...selectedEnv.tls, certPath: e.target.value }
                          })
                        }
                      />
                    </div>
                    <div className="field">
                      <label>Key path</label>
                      <input
                        value={selectedEnv.tls.keyPath ?? ''}
                        onChange={(e) =>
                          patchEnv({
                            tls: { ...selectedEnv.tls, keyPath: e.target.value }
                          })
                        }
                      />
                    </div>
                  </div>
                </div>
              ) : null}

              {tab === 'import' ? (
                <div className="stack-gap">
                  <h1 className="section-title">
                    OpenAPI import / export
                    <InfoTip label="OpenAPI import">
                      Paste an OpenAPI 3.0, 3.1 or Swagger 2 document (YAML or JSON). Each
                      operation becomes a route with one response per status code, built from
                      the spec&apos;s examples or schemas. Export downloads this environment as
                      OpenAPI.
                    </InfoTip>
                  </h1>
                  <textarea
                    className="openapi-source"
                    aria-label="OpenAPI document"
                    spellCheck={false}
                    style={{ minHeight: 280 }}
                    value={openApiText}
                    onChange={(e) => setOpenApiText(e.target.value)}
                    placeholder="openapi: 3.0.3 ..."
                  />
                  <div className="row">
                    <button
                      className="btn primary"
                      disabled={busy || readOnly || !openApiText.trim()}
                      onClick={async () => {
                        // R1: the target is fixed when the action starts; the
                        // confirm names it, and a switch while it is open cancels
                        const target = { id: selectedEnv.id, name: selectedEnv.name };
                        const source = openApiText;
                        const replace = replaceMatching;
                        if (replace) {
                          const approved = await confirm({
                            title: `Replace matching routes in “${target.name}”?`,
                            description: `Routes in ${target.name} with the same method and path get their generated responses and request sample refreshed from this spec. Their id, folder, rules and scripts stay. New routes are added to ${target.name} as usual.`,
                            confirmLabel: `Import into ${target.name}`,
                            danger: true
                          });
                          if (!approved) return;
                          if (selectedEnvIdRef.current !== target.id) {
                            fail(`The environment changed while the dialog was open, so nothing was imported into ${target.name}.`);
                            return;
                          }
                        }
                        setBusy(true);
                        try {
                          const { environment: next, summary: server } = await importOpenApi(target.id, source, replace);
                          setEnvironments((prev) =>
                            prev.map((e) => (e.id === next.id ? next : e))
                          );
                          const summary = fromServerSummary(server);
                          if (selectedEnvIdRef.current === target.id) setImportSummary(summary);
                          ok(`OpenAPI imported into ${target.name}`, importSummaryText(summary));
                        } catch (err) {
                          fail(errorMessage(err, 'Import failed'));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Import OpenAPI
                    </button>
                    <label className="row-inline small" title="Off: routes already in this environment (same method and path) are skipped">
                      <input
                        type="checkbox"
                        checked={replaceMatching}
                        onChange={(e) => setReplaceMatching(e.target.checked)}
                      />{' '}
                      Replace matching routes
                    </label>
                    <a
                      className="btn"
                      href={`/api/environments/${selectedEnv.id}/export/openapi`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Export OpenAPI
                    </a>
                    <a
                      className="btn"
                      href={`/api/environments/${selectedEnv.id}/export/json`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Export JSON
                    </a>
                  </div>
                  {importSummary ? (
                    <div className="import-summary" role="status" data-testid="import-summary">
                      <p>{importSummaryText(importSummary)}</p>
                      {importSummary.skipped?.length ? (
                        <>
                          <p className="muted">Already in this environment, so skipped:</p>
                          <ul data-testid="import-skipped">
                            {importSummary.skipped.map((p) => (
                              <li key={p}>
                                <code>{p}</code>
                              </li>
                            ))}
                          </ul>
                        </>
                      ) : null}
                      {importSummary.placeholders.length ? (
                        <>
                          <p className="muted">
                            These responses had no example or schema in the spec, so they
                            have a placeholder body:
                          </p>
                          <ul>
                            {importSummary.placeholders.map((p) => (
                              <li key={p}>
                                <code>{p}</code>
                              </li>
                            ))}
                          </ul>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : (
            <div className="hero-empty">
              <div>
                <h1>Mockora</h1>
                <p>Select an environment.</p>
              </div>
            </div>
          )}
        </main>

        <aside className="panel logs-aside">
          {selectedEnv ? (
            <LogsPanel
              logs={logs}
              baseUrl={selectedStatus?.baseUrl}
              busy={busy}
              onClear={async () => {
                await clearLogs(selectedEnv.id);
                setLogs([]);
              }}
              onMock={async (logId) => {
                setBusy(true);
                try {
                  const result = await autoMockFromLog(selectedEnv.id, logId);
                  setEnvironments((prev) =>
                    prev.map((e) =>
                      e.id === result.environment.id ? result.environment : e
                    )
                  );
                  setSelectedRouteId(result.route.id);
                  setTab('route');
                  ok(
                    'Route created from log',
                    `${result.route.method} ${result.route.path}`
                  );
                } catch (err) {
                  fail(err instanceof Error ? err.message : 'Auto-mock failed');
                } finally {
                  setBusy(false);
                }
              }}
            />
          ) : null}
        </aside>
      </div>
      {shareTarget ? (() => {
        const env = environments.find((e) => e.id === shareTarget.envId);
        if (!env) return null;
        const folder = shareTarget.folderId
          ? (env.folders ?? []).find((f) => f.id === shareTarget.folderId)
          : null;
        return (
          <ShareDialog
            target={
              folder
                ? { type: 'folder', id: folder.id, environmentId: env.id }
                : { type: 'environment', id: env.id }
            }
            label={folder ? `${env.name} / ${folder.name}` : env.name}
            link={treeLink(env.id, folder?.id)}
            sharingEnabled={sharingEnabled}
            desktopMode={isDesktop}
            onClose={() => setShareTarget(null)}
            onToast={panelToast}
          />
        );
      })() : null}
    </div>
  );
}
