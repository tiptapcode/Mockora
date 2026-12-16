import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  compareEnvironmentsByOrder,
  createDefaultEnvironment,
  normalizeEnvironment,
  type EnvironmentDefinition,
  type Organization,
  type Workspace
} from '@mockora/shared';
import type { EgressPolicy } from '@mockora/runtime';
import {
  envTokenMatches,
  generateEnvToken,
  type EnvTokenRecord
} from './auth/env-tokens.js';
import { EnvironmentMemoryCache } from './cache/memory-cache.js';
import {
  FileCassetteStore,
  PgCassetteStore,
  type CassetteStore
} from './cassette-store.js';
import { RedisCacheBus } from './cache/redis-bus.js';
import { log } from './ops/logger.js';
import { databaseEnabled, isDesktopMode, migrate } from './db/pool.js';
import {
  ControlPlaneRepository,
  OrderVersionConflictError,
  VersionConflictError,
  resolvePatch,
  nameKey,
  slugify,
  type EnvPatch
} from './db/repository.js';
import { HASH_MASTER_SECRET_NAME } from './cassette-hash-key.js';
import { settingBool, settingList } from './config.js';
import { conflictError, validationError, withDbRetry } from './http-errors.js';
export { OrderVersionConflictError, VersionConflictError, type EnvPatch } from './db/repository.js';

const dataDir = path.resolve(
  process.env.MOCKORA_DATA_DIR || path.resolve(process.cwd(), 'data')
);
const dataFile = path.join(dataDir, 'environments.json');
const metaFile = path.join(dataDir, 'control-plane.json');
const cassettesDir = path.join(dataDir, 'cassettes');
const tokensFile = path.join(dataDir, 'env-tokens.json');
const hashMasterFile = path.join(dataDir, 'secrets', 'cassette-hash.key');


/** Deployment-wide extra allow-list entries (comma separated). */
function deploymentAllowList() {
  return settingList('MOCKORA_EGRESS_ALLOWLIST').map((h) => h.toLowerCase());
}

type FileMeta = {
  organizations: Organization[];
  workspaces: Workspace[];
};

export type RuntimeReloader = {
  onEnvironmentChanged: (env: EnvironmentDefinition | null, deletedId?: string) => Promise<void>;
};

/**
 * Control-plane store:
 * - MOCKORA_MODE=desktop|local → always file JSON (no Postgres/Redis)
 * - PostgreSQL is source of truth when DATABASE_URL is set (server/web)
 * - In-memory cache is the data-plane hot path
 * - Redis pub/sub keeps multi-pod caches coherent
 * - File JSON remains a local-dev fallback without Postgres
 */
export class EnvironmentStore {
  private fileEnvs = new Map<string, EnvironmentDefinition>();
  private orgs: Organization[] = [];
  private workspaces: Workspace[] = [];
  readonly cache = new EnvironmentMemoryCache();
  private repo: ControlPlaneRepository | null = null;
  private bus = new RedisCacheBus();
  private reloader: RuntimeReloader | null = null;
  private mode: 'postgres' | 'file' = 'file';
  private fileTokens = new Map<string, EnvTokenRecord>();
  /** A1 cassette persistence for the active storage mode. */
  cassettes: CassetteStore = new FileCassetteStore(cassettesDir);

  private authRevokedHandler: (() => void) | null = null;

  /** R3-1: run on every instance (this one included) after a revocation. */
  onAuthRevoked(handler: () => void) {
    this.authRevokedHandler = handler;
  }

  /** R3-1: tell every instance to re-check its open SSE streams. */
  async publishAuthRevoked() {
    this.authRevokedHandler?.();
    await this.bus.publish({ type: 'auth.revoked' }).catch((err) => {
      log.warn('auth.revoked_publish_failed', { error: String((err as Error)?.message ?? err) });
    });
  }

  setReloader(reloader: RuntimeReloader) {
    this.reloader = reloader;
  }

  getMode() {
    return this.mode;
  }

  /**
   * H-7: the deployment master for per-org cassette hash keys. Postgres keeps
   * it in instance_secrets (shared by every instance); desktop keeps it in a
   * 0600 file in the data dir. Created once, on first use.
   */
  async cassetteHashMaster(create: () => string): Promise<string> {
    if (this.repo) return this.repo.instanceSecret(HASH_MASTER_SECRET_NAME, create);
    try {
      const existing = (await readFile(hashMasterFile, 'utf8')).trim();
      if (existing) return existing;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await mkdir(path.dirname(hashMasterFile), { recursive: true, mode: 0o700 });
    const value = create();
    try {
      await writeFile(hashMasterFile, `${value}\n`, { mode: 0o600, flag: 'wx' });
      return value;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      return (await readFile(hashMasterFile, 'utf8')).trim();
    }
  }

  /** H-7: the organization an environment belongs to (through its workspace). */
  organizationOf(env: EnvironmentDefinition): string | null {
    const ws = this.workspaces.find((w) => w.id === env.workspaceId);
    return ws?.organizationId ?? null;
  }

  async init() {
    if (databaseEnabled()) {
      this.mode = 'postgres';
      this.repo = new ControlPlaneRepository();
      this.cassettes = new PgCassetteStore(this.repo);
      await migrate();
      await this.repo.ensureSeed();
      await this.repo.backfillNameKeys((kind, id, name) =>
        log.warn('name_key.duplicate', { kind, id, name, note: 'an older sibling already has this name; rename one of them' })
      );
      const envs = await this.repo.listEnvironments();
      this.cache.replaceAll(envs);
      this.orgs = await this.repo.listOrganizations();
      this.workspaces = await this.repo.listWorkspaces();
      try {
        await this.repo.repairRouteIndex();
      } catch {
        // repairing a missing route index is best-effort on boot
      }
      await this.bus.start(async (event) => {
        if (event.type === 'auth.revoked') {
          this.authRevokedHandler?.();
          return;
        }
        if (event.type === 'cache.flush') {
          const all = await this.repo!.listEnvironments();
          this.cache.replaceAll(all);
          return;
        }
        if (event.type === 'workspaces.reload') {
          this.workspaces = await this.repo!.listWorkspaces();
          return;
        }
        if (event.type === 'environment.delete') {
          this.cache.delete(event.environmentId);
          await this.reloader?.onEnvironmentChanged(null, event.environmentId);
          return;
        }
        if (
          event.type === 'environment.upsert' ||
          event.type === 'environment.reload'
        ) {
          const env = await this.repo!.getEnvironment(event.environmentId);
          if (env) {
            this.cache.upsert(env);
            await this.reloader?.onEnvironmentChanged(env);
          }
        }
      });
      return;
    }

    this.mode = 'file';
    await mkdir(dataDir, { recursive: true });
    await this.loadFileTokens();

    const now = new Date().toISOString();
    const seedOrg: Organization = {
      id: 'local-org',
      name: 'Local Org',
      slug: 'local',
      createdAt: now,
      updatedAt: now
    };
    const seedWs: Workspace = {
      id: 'local-workspace',
      organizationId: 'local-org',
      name: 'Default',
      slug: 'default',
      department: 'engineering',
      createdAt: now,
      updatedAt: now
    };

    try {
      const metaRaw = await readFile(metaFile, 'utf8');
      const meta = JSON.parse(metaRaw) as FileMeta;
      this.orgs = Array.isArray(meta.organizations) ? meta.organizations : [seedOrg];
      this.workspaces = Array.isArray(meta.workspaces) ? meta.workspaces : [seedWs];
    } catch {
      this.orgs = [seedOrg];
      this.workspaces = [seedWs];
      await this.persistMeta();
    }

    if (!this.orgs.length) this.orgs = [seedOrg];
    if (!this.workspaces.length) this.workspaces = [seedWs];
    const defaultWorkspaceId = this.workspaces[0]!.id;

    try {
      const raw = await readFile(dataFile, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { environments?: unknown[] })?.environments)
          ? ((parsed as { environments: unknown[] }).environments)
          : [];
      for (const item of items) {
        const env = normalizeEnvironment({
          ...((item as object) ?? {}),
          workspaceId:
            (item as EnvironmentDefinition)?.workspaceId ?? defaultWorkspaceId
        });
        this.fileEnvs.set(env.id, env);
        this.cache.upsert(env);
      }
    } catch {
      // Fresh install: org/workspace only — no starter mock environment.
      await this.persistFile();
    }
  }

  listOrganizations() {
    return [...this.orgs];
  }

  listWorkspaces(organizationId?: string) {
    return this.workspaces.filter((w) =>
      organizationId ? w.organizationId === organizationId : true
    );
  }

  /**
   * DE-1: names are unique per parent, compared after NFKC, case folding,
   * trimming and collapsing whitespace (nameKey), and so are slugs. Postgres
   * enforces the slug and the name key too; that race maps to 409.
   */
  private assertUniqueName(kind: 'organization' | 'workspace', siblings: { name: string; slug: string }[], name: string, slug?: string) {
    const norm = nameKey;
    const wanted = slug ? slugify(slug) : slugify(name);
    if (siblings.some((s) => norm(s.name) === norm(name) || (wanted && s.slug === wanted))) {
      throw kind === 'organization'
        ? conflictError('organization_exists', 'name', `An organization named "${name}" already exists`)
        : conflictError('workspace_exists', 'name', `A workspace named "${name}" already exists in this organization`);
    }
  }

  async createOrganization(input: { name: string; slug?: string }) {
    this.assertUniqueName('organization', this.orgs, input.name, input.slug);
    if (this.repo) {
      const org = await this.repo.createOrganization(input);
      this.orgs = await this.repo.listOrganizations();
      return org;
    }
    const now = new Date().toISOString();
    const org: Organization = {
      id: crypto.randomUUID(),
      name: input.name,
      slug: '',
      createdAt: now,
      updatedAt: now
    };
    org.slug = slugify(input.slug || input.name) || `org-${org.id.slice(0, 8)}`;
    this.orgs.push(org);
    await this.persistMeta();
    return org;
  }

  async deleteOrganization(id: string) {
    const ownedWorkspaces = this.workspaces.filter((w) => w.organizationId === id);
    for (const ws of ownedWorkspaces) {
      await this.deleteWorkspace(ws.id);
    }
    if (this.repo) {
      const ok = await this.repo.deleteOrganization(id);
      this.orgs = await this.repo.listOrganizations();
      this.workspaces = await this.repo.listWorkspaces();
      return ok;
    }
    const before = this.orgs.length;
    this.orgs = this.orgs.filter((o) => o.id !== id);
    await this.persistMeta();
    return this.orgs.length < before;
  }

  async createWorkspace(input: {
    organizationId: string;
    name: string;
    slug?: string;
    department?: string;
    /** When true, create an empty starter environment. Default off — user adds mocks explicitly. */
    seedEnvironment?: boolean;
  }) {
    const { seedEnvironment = false, ...rest } = input;
    this.assertUniqueName('workspace', this.listWorkspaces(rest.organizationId), rest.name, rest.slug);
    if (this.repo) {
      const ws = await this.repo.createWorkspace(rest);
      this.workspaces = await this.repo.listWorkspaces();
      if (seedEnvironment) {
        await this.create({
          name: 'Environment 1',
          workspaceId: ws.id
        });
      }
      return ws;
    }
    const now = new Date().toISOString();
    const ws: Workspace = {
      id: crypto.randomUUID(),
      organizationId: rest.organizationId,
      name: rest.name,
      slug: '',
      department: rest.department ?? '',
      createdAt: now,
      updatedAt: now
    };
    ws.slug = slugify(rest.slug || rest.name) || `ws-${ws.id.slice(0, 8)}`;
    this.workspaces.push(ws);
    await this.persistMeta();
    if (seedEnvironment) {
      await this.create({
        name: 'Environment 1',
        workspaceId: ws.id
      });
    }
    return ws;
  }

  async deleteWorkspace(id: string) {
    // Cascade: stop + remove environments owned by this workspace
    const owned = this.list(id);
    for (const env of owned) {
      await this.remove(env.id);
    }
    if (this.repo) {
      const ok = await this.repo.deleteWorkspace(id);
      this.workspaces = await this.repo.listWorkspaces();
      return ok;
    }
    const before = this.workspaces.length;
    this.workspaces = this.workspaces.filter((w) => w.id !== id);
    await this.persistMeta();
    await this.persistFile();
    return this.workspaces.length < before;
  }

  /** Next free mock listen port across all environments. */
  nextPort(start = 4010) {
    const used = new Set(this.list().map((e) => e.port));
    let port = start;
    while (used.has(port)) port += 1;
    return port;
  }

  list(workspaceId?: string) {
    // Data-plane hot path: always serve from in-memory cache
    return this.cache.list(workspaceId);
  }

  get(id: string) {
    return this.cache.get(id) ?? this.fileEnvs.get(id) ?? null;
  }

  /** Cross-workspace route inspection (Postgres index, or in-memory scan). */
  async searchRoutes(query: {
    q?: string;
    workspaceId?: string;
    method?: string;
    limit?: number;
  }) {
    if (this.repo) {
      return this.repo.searchRoutes(query);
    }
    const limit = Math.min(query.limit ?? 100, 500);
    const q = (query.q || '').toLowerCase();
    const method = query.method?.toUpperCase();
    const hits: Array<{
      routeId: string;
      environmentId: string;
      workspaceId: string | null;
      method: string;
      path: string;
      name: string;
      enabled: boolean;
      responseCount: number;
      updatedAt: string;
    }> = [];
    for (const env of this.list(query.workspaceId)) {
      for (const route of env.routes ?? []) {
        if (method && route.method !== method) continue;
        const label = (route.documentation || route.path || '').toLowerCase();
        if (
          q &&
          !route.path.toLowerCase().includes(q) &&
          !label.includes(q) &&
          !route.method.toLowerCase().includes(q)
        ) {
          continue;
        }
        hits.push({
          routeId: route.id,
          environmentId: env.id,
          workspaceId: env.workspaceId ?? null,
          method: route.method,
          path: route.path,
          name: route.documentation || route.path || '',
          enabled: route.enabled !== false,
          responseCount: route.responses?.length ?? 0,
          updatedAt: env.updatedAt
        });
        if (hits.length >= limit) return hits;
      }
    }
    return hits;
  }

  nextSortOrder(workspaceId?: string | null) {
    const siblings = this.list(workspaceId ?? undefined);
    if (!siblings.length) return 0;
    return Math.max(...siblings.map((e) => e.sortOrder ?? 0)) + 1;
  }

  /**
   * D-3 / A6: versioned reorder. Throws OrderVersionConflictError when
   * `expectedOrderVersion` is stale; bumps the version of every moved env.
   */
  async reorderEnvironments(
    workspaceId: string,
    orderedIds: string[],
    expectedOrderVersion?: number
  ): Promise<{ environments: EnvironmentDefinition[]; envOrderVersion: number } | null> {
    if (this.repo) {
      const repo = this.repo;
      const result = await withDbRetry(() => repo.reorderEnvironments(workspaceId, orderedIds, expectedOrderVersion));
      if (!result) return null;
      for (const env of result.environments) this.cache.upsert(env);
      this.workspaces = await this.repo.listWorkspaces();
      for (const id of result.moved) {
        await this.bus.publish({ type: 'environment.upsert', environmentId: id, workspaceId });
      }
      await this.bus.publish({ type: 'workspaces.reload' });
      return { environments: result.environments, envOrderVersion: result.envOrderVersion };
    }
    const ws = this.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return null;
    const current = ws.envOrderVersion ?? 1;
    const owned = this.list(workspaceId);
    if (expectedOrderVersion !== undefined && expectedOrderVersion !== current) {
      throw new OrderVersionConflictError(current, owned);
    }
    const byId = new Map(owned.map((e) => [e.id, e]));
    for (let i = 0; i < orderedIds.length; i++) {
      const id = orderedIds[i]!;
      const env = byId.get(id);
      if (!env || env.sortOrder === i) continue;
      const next = normalizeEnvironment({
        ...env,
        sortOrder: i,
        version: env.version + 1,
        updatedAt: new Date().toISOString()
      });
      this.fileEnvs.set(id, next);
      this.cache.upsert(next);
    }
    ws.envOrderVersion = current + 1;
    ws.updatedAt = new Date().toISOString();
    await this.persistFile();
    await this.persistMeta();
    return { environments: this.list(workspaceId), envOrderVersion: ws.envOrderVersion };
  }

  async create(input: Partial<EnvironmentDefinition> & { workspaceId?: string }) {
    // R3: a client-chosen id never replaces an existing environment
    if (input.id !== undefined) {
      if (typeof input.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.id)) {
        throw validationError('id', 'id must be 1-64 letters, digits, "-" or "_"');
      }
      if (this.repo && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id)) {
        throw validationError('id', 'id must be a UUID');
      }
      if (this.get(input.id) || (this.repo && (await this.repo.getEnvironment(input.id)))) {
        throw conflictError('env_exists', 'id', 'An environment with this id already exists');
      }
    }
    if (this.repo) {
      const workspaceId =
        input.workspaceId ||
        this.workspaces[0]?.id ||
        (await this.ensureDefaultWorkspace());
      const repo = this.repo;
      const env = await withDbRetry(() => repo.createEnvironment(workspaceId, {
        ...input,
        port: input.port ?? this.nextPort(),
        sortOrder:
          typeof input.sortOrder === 'number'
            ? input.sortOrder
            : undefined
      }));
      this.cache.upsert(env);
      await this.bus.publish({
        type: 'environment.upsert',
        environmentId: env.id,
        workspaceId: env.workspaceId
      });
      return env;
    }

    const workspaceId = input.workspaceId ?? this.workspaces[0]?.id ?? null;
    const env = createDefaultEnvironment({
      ...input,
      port: input.port ?? this.nextPort(),
      workspaceId,
      sortOrder:
        typeof input.sortOrder === 'number'
          ? input.sortOrder
          : this.nextSortOrder(workspaceId)
    });
    this.fileEnvs.set(env.id, env);
    this.cache.upsert(env);
    await this.persistFile();
    return env;
  }

  /** A6: pass `expectedVersion` (from If-Match) to reject stale writes. */
  async update(
    id: string,
    patch: EnvPatch,
    expectedVersion?: number
  ) {
    if (this.repo) {
      let env: EnvironmentDefinition | null;
      try {
        env = await withDbRetry(() => this.repo!.updateEnvironment(id, patch, expectedVersion));
      } catch (err) {
        // D-1: never let the cache drift from the database after a failed write
        if (err instanceof VersionConflictError) this.cache.upsert(err.current);
        else await this.resyncFromDb(id).catch(() => undefined);
        throw err;
      }
      if (!env) return null;
      this.cache.upsert(env);
      await this.bus.publish({
        type: 'environment.upsert',
        environmentId: env.id,
        workspaceId: env.workspaceId
      });
      // Local reload when Redis is off; with Redis, this pod receives its own pub/sub event
      if (!RedisCacheBus.enabled()) {
        await this.reloader?.onEnvironmentChanged(env);
      }
      return env;
    }

    const current = this.fileEnvs.get(id);
    if (!current) return null;
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      throw new VersionConflictError(current);
    }
    const { version: _ignored, ...rest } = resolvePatch(patch, current);
    const next = normalizeEnvironment({
      ...current,
      ...rest,
      id: current.id,
      updatedAt: new Date().toISOString(),
      version: current.version + 1
    });
    this.fileEnvs.set(id, next);
    this.cache.upsert(next);
    await this.persistFile();
    await this.reloader?.onEnvironmentChanged(next);
    return next;
  }

  /** Reload one environment from Postgres into the cache (or drop it). */
  private async resyncFromDb(id: string) {
    if (!this.repo) return;
    const fresh = await this.repo.getEnvironment(id);
    if (fresh) this.cache.upsert(fresh);
    else this.cache.delete(id);
  }

  async remove(id: string) {
    if (this.repo) {
      const ok = await this.repo.deleteEnvironment(id);
      if (!ok) return false;
      this.cache.delete(id);
      await this.bus.publish({ type: 'environment.delete', environmentId: id });
      if (!RedisCacheBus.enabled()) {
        await this.reloader?.onEnvironmentChanged(null, id);
      }
      return true;
    }
    const ok = this.fileEnvs.delete(id);
    this.cache.delete(id);
    if (ok) {
      if (this.fileTokens.delete(id)) await this.persistFileTokens();
      // P-8: the cassette goes with the environment (Postgres cascades)
      await this.cassettes.clear(id).catch(() => undefined);
      await this.persistFile();
      await this.reloader?.onEnvironmentChanged(null, id);
    }
    return ok;
  }

  private async ensureDefaultWorkspace() {
    if (this.workspaces[0]) return this.workspaces[0].id;
    const orgs = await this.listOrganizations();
    let org = orgs[0];
    if (!org) org = await this.createOrganization({ name: 'Default Org' });
    const ws = await this.createWorkspace({
      organizationId: org.id,
      name: 'Default',
      department: 'engineering'
    });
    return ws.id;
  }

  private async persistMeta() {
    const payload: FileMeta = {
      organizations: this.orgs,
      workspaces: this.workspaces
    };
    await writeFile(metaFile, JSON.stringify(payload, null, 2), 'utf8');
  }

  private async persistFile() {
    await writeFile(
      dataFile,
      JSON.stringify([...this.fileEnvs.values()], null, 2),
      'utf8'
    );
  }

  // ---- A4: environment access tokens ----

  private async loadFileTokens() {
    let raw: string;
    try {
      raw = await readFile(tokensFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const parsed = JSON.parse(raw) as EnvTokenRecord[];
    for (const rec of Array.isArray(parsed) ? parsed : []) {
      if (rec && typeof rec.environmentId === 'string' && typeof rec.tokenHash === 'string') {
        this.fileTokens.set(rec.environmentId, rec);
      }
    }
  }

  private async persistFileTokens() {
    const tmp = `${tokensFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify([...this.fileTokens.values()], null, 2), {
      encoding: 'utf8',
      mode: 0o600
    });
    await rename(tmp, tokensFile);
    await chmod(tokensFile, 0o600).catch(() => undefined);
  }

  /** Rotate (or create) the token; the raw value is returned once only. */
  async rotateEnvToken(environmentId: string) {
    const { raw, hash, prefix } = generateEnvToken();
    const createdAt = new Date().toISOString();
    if (this.repo) {
      await this.repo.setEnvToken(environmentId, hash, prefix);
    } else {
      this.fileTokens.set(environmentId, {
        environmentId,
        tokenHash: hash,
        tokenPrefix: prefix,
        createdAt
      });
      await this.persistFileTokens();
    }
    return { token: raw, tokenPrefix: prefix, createdAt };
  }

  async envTokenInfo(environmentId: string) {
    const rec = this.repo
      ? await this.repo.getEnvToken(environmentId)
      : this.fileTokens.get(environmentId) ?? null;
    return rec
      ? { configured: true, tokenPrefix: rec.tokenPrefix, createdAt: rec.createdAt }
      : { configured: false as const };
  }

  async verifyEnvToken(environmentId: string, raw: string) {
    const rec = this.repo
      ? await this.repo.getEnvToken(environmentId)
      : this.fileTokens.get(environmentId) ?? null;
    return rec ? envTokenMatches(raw, rec.tokenHash) : false;
  }

  // ---- A4: egress allow-list ----

  async setWorkspaceEgressAllowList(workspaceId: string, hosts: string[]) {
    if (this.repo) {
      const ws = await this.repo.setWorkspaceEgressAllowList(workspaceId, hosts);
      this.workspaces = await this.repo.listWorkspaces();
      return ws;
    }
    const ws = this.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return null;
    ws.egressAllowList = hosts;
    ws.updatedAt = new Date().toISOString();
    await this.persistMeta();
    return ws;
  }

  /**
   * Egress policy for an environment: deny-by-default in server mode using the
   * workspace allow-list (+ MOCKORA_EGRESS_ALLOWLIST); off in desktop/local.
   */
  egressPolicyFor(environmentId: string): EgressPolicy {
    return this.egressPolicyForWorkspace(this.get(environmentId)?.workspaceId ?? null);
  }

  /** D8: the same policy before an environment exists (POST /api/environments). */
  egressPolicyForWorkspace(workspaceId: string | null): EgressPolicy {
    if (isDesktopMode()) {
      return { enforce: false, allowHosts: [], allowPrivate: true };
    }
    const ws = workspaceId ? this.workspaces.find((w) => w.id === workspaceId) : undefined;
    return {
      enforce: true,
      allowHosts: [...(ws?.egressAllowList ?? []), ...deploymentAllowList()],
      allowPrivate: settingBool('MOCKORA_ALLOW_PRIVATE_EGRESS')
    };
  }

  stats() {
    return {
      mode: this.mode,
      runtime: isDesktopMode() ? 'desktop' : 'server',
      cacheSize: this.cache.size(),
      redis: RedisCacheBus.enabled(),
      postgres: databaseEnabled()
    };
  }
}
