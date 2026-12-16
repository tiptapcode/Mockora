import {
  createDefaultEnvironment,
  normalizeCassette,
  normalizeEnvironment,
  type CassetteDocument,
  type CassetteInteraction,
  type EnvironmentDefinition,
  type Organization,
  type Workspace
} from '@mockora/shared';
import type pg from 'pg';
import { settingInt } from '../config.js';
import { getPool } from './pool.js';

/**
 * A patch, or a function computing the patch from the row as it is under the
 * lock. Use the function form for read-modify-write (route/data/callback
 * edits) so a concurrent write to another part of the definition is never
 * overwritten with a stale copy (D-1).
 */
export type EnvPatch =
  | Partial<EnvironmentDefinition>
  | ((current: EnvironmentDefinition) => Partial<EnvironmentDefinition>);

export function resolvePatch(patch: EnvPatch, current: EnvironmentDefinition) {
  return typeof patch === 'function' ? patch(current) : patch;
}

/**
 * Columns already stored beside `definition`. The JSON keeps routes, scripts,
 * and the rest of the mock; name, port, order, and version stay in columns.
 */
export function persistedDefinition(env: EnvironmentDefinition): Record<string, unknown> {
  const {
    id: _id,
    workspaceId: _workspaceId,
    name: _name,
    port: _port,
    sortOrder: _sortOrder,
    version: _version,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...rest
  } = env;
  return rest;
}

/** 0 or negative disables the cap. */
function cassetteMaxRows() {
  const n = settingInt('MOCKORA_CASSETTE_MAX_ROWS');
  return n === undefined ? 100_000 : n;
}

/** URL slug; empty when the input has no ASCII letters or digits (the store then picks a unique one). */
export function slugify(input: string) {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
}

/**
 * The uniqueness key of an organization or workspace name: NFKC, whitespace
 * collapsed and trimmed, case folded. "Café" typed with a combining accent,
 * "CAFÉ", "  cafe\u0301  " and "Ｃａｆé" are one name. Look-alikes from other
 * scripts (a Cyrillic А next to a Latin A) are not detected.
 */
export function nameKey(input: string) {
  return input
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFKC');
}

function mapOrg(row: any): Organization {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

function mapWorkspace(row: any): Workspace {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    slug: row.slug,
    department: row.department ?? '',
    egressAllowList: Array.isArray(row.egress_allow_list)
      ? row.egress_allow_list.filter((h: unknown) => typeof h === 'string')
      : [],
    envOrderVersion: typeof row.env_order_version === 'number' ? row.env_order_version : 1,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

function mapEnvironment(row: any): EnvironmentDefinition {
  const definition =
    typeof row.definition === 'string'
      ? JSON.parse(row.definition)
      : row.definition;
  return normalizeEnvironment({
    ...definition,
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name ?? definition.name,
    port: row.port ?? definition.port,
    sortOrder:
      typeof row.sort_order === 'number'
        ? row.sort_order
        : definition.sortOrder ?? 0,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    version: typeof row.version === 'number' ? row.version : definition.version
  });
}

/** D-3: the caller's If-Match did not match the workspace's environment-order version. */
export class OrderVersionConflictError extends Error {
  constructor(
    readonly currentVersion: number,
    readonly environments: EnvironmentDefinition[]
  ) {
    super(`Environment order changed (current version ${currentVersion})`);
    this.name = 'OrderVersionConflictError';
  }
}

/** A6: the caller's If-Match did not match the stored version. */
/** A2 / EN-42: a write carried a fencing token older than the current owner's. */
export class StaleFenceError extends Error {
  readonly status = 409;
  readonly reason = 'stale_fencing_token';
  constructor(
    readonly environmentId: string,
    readonly token: number
  ) {
    super(`Stale fencing token ${token} for environment ${environmentId}`);
    this.name = 'StaleFenceError';
  }
}

export class VersionConflictError extends Error {
  constructor(readonly current: EnvironmentDefinition) {
    super(`Environment changed (current version ${current.version})`);
    this.name = 'VersionConflictError';
  }
}

export class ControlPlaneRepository {
  /**
   * Fills name_key for rows that predate the column. A row whose key is already
   * taken by an older sibling keeps NULL (and is reported) rather than failing the boot.
   */
  async backfillNameKeys(onDuplicate: (kind: 'organization' | 'workspace', id: string, name: string) => void = () => undefined) {
    const pool = getPool();
    const orgs = await pool.query(`SELECT id, name FROM organizations WHERE name_key IS NULL ORDER BY created_at ASC`);
    for (const row of orgs.rows as { id: string; name: string }[]) {
      try {
        await pool.query(`UPDATE organizations SET name_key = $2 WHERE id = $1 AND name_key IS NULL`, [row.id, nameKey(row.name)]);
      } catch (err) {
        if ((err as { code?: string }).code !== '23505') throw err;
        onDuplicate('organization', row.id, row.name);
      }
    }
    const wss = await pool.query(`SELECT id, name FROM workspaces WHERE name_key IS NULL ORDER BY created_at ASC`);
    for (const row of wss.rows as { id: string; name: string }[]) {
      try {
        await pool.query(`UPDATE workspaces SET name_key = $2 WHERE id = $1 AND name_key IS NULL`, [row.id, nameKey(row.name)]);
      } catch (err) {
        if ((err as { code?: string }).code !== '23505') throw err;
        onDuplicate('workspace', row.id, row.name);
      }
    }
    // name_key stays nullable so a legacy duplicate can keep NULL. The partial
    // unique index already enforces uniqueness for every non-null key.
  }

  async ensureSeed() {
    const existing = await getPool().query(`SELECT id FROM organizations LIMIT 1`);
    if (existing.rowCount && existing.rowCount > 0) return;

    const orgId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const now = new Date();
    await getPool().query(
      `INSERT INTO organizations (id, name, slug, name_key, created_at, updated_at)
       VALUES ($1, $2, $3, $5, $4, $4)`,
      [orgId, 'Acme Corp', 'acme', now, nameKey('Acme Corp')]
    );
    await getPool().query(
      `INSERT INTO workspaces (id, organization_id, name, slug, department, name_key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $7, $6, $6)`,
      [workspaceId, orgId, 'Payments Platform', 'payments', 'payments', now, nameKey('Payments Platform')]
    );

    // Org + workspace only — environments are created explicitly in Studio.
  }

  async listOrganizations() {
    const res = await getPool().query(
      `SELECT * FROM organizations ORDER BY name ASC`
    );
    return res.rows.map(mapOrg);
  }

  async createOrganization(input: { name: string; slug?: string }) {
    const id = crypto.randomUUID();
    const now = new Date();
    const slug = slugify(input.slug || input.name) || `org-${id.slice(0, 8)}`;
    const res = await getPool().query(
      `INSERT INTO organizations (id, name, slug, name_key, created_at, updated_at)
       VALUES ($1, $2, $3, $5, $4, $4)
       RETURNING *`,
      [id, input.name, slug, now, nameKey(input.name)]
    );
    return mapOrg(res.rows[0]);
  }

  async deleteOrganization(id: string) {
    const res = await getPool().query(
      `DELETE FROM organizations WHERE id = $1`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listWorkspaces(organizationId?: string) {
    const res = organizationId
      ? await getPool().query(
          `SELECT * FROM workspaces WHERE organization_id = $1 ORDER BY name ASC`,
          [organizationId]
        )
      : await getPool().query(`SELECT * FROM workspaces ORDER BY name ASC`);
    return res.rows.map(mapWorkspace);
  }

  async createWorkspace(input: {
    organizationId: string;
    name: string;
    slug?: string;
    department?: string;
  }) {
    const id = crypto.randomUUID();
    const now = new Date();
    const slug = slugify(input.slug || input.name) || `ws-${id.slice(0, 8)}`;
    const res = await getPool().query(
      `INSERT INTO workspaces (id, organization_id, name, slug, department, name_key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $7, $6, $6)
       RETURNING *`,
      [
        id,
        input.organizationId,
        input.name,
        slug,
        input.department ?? '',
        now,
        nameKey(input.name)
      ]
    );
    return mapWorkspace(res.rows[0]);
  }

  async deleteWorkspace(id: string) {
    const res = await getPool().query(`DELETE FROM workspaces WHERE id = $1`, [
      id
    ]);
    return (res.rowCount ?? 0) > 0;
  }

  async listEnvironments(workspaceId?: string) {
    const res = workspaceId
      ? await getPool().query(
          `SELECT * FROM environments WHERE workspace_id = $1 ORDER BY sort_order ASC, name ASC`,
          [workspaceId]
        )
      : await getPool().query(
          `SELECT * FROM environments ORDER BY sort_order ASC, name ASC`
        );
    return res.rows.map(mapEnvironment);
  }

  async nextSortOrder(workspaceId: string) {
    const res = await getPool().query(
      `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM environments WHERE workspace_id = $1`,
      [workspaceId]
    );
    return Number(res.rows[0]?.next ?? 0);
  }

  /**
   * D-3 / A6: reorder under the workspace row lock. `expectedOrderVersion`
   * (If-Match) must equal workspaces.env_order_version. Every environment
   * whose position changes gets version + 1; the order version is bumped.
   */
  async reorderEnvironments(
    workspaceId: string,
    orderedIds: string[],
    expectedOrderVersion?: number
  ): Promise<{ environments: EnvironmentDefinition[]; envOrderVersion: number; moved: string[] } | null> {
    const client = await getPool().connect();
    const moved: string[] = [];
    let orderVersion: number;
    try {
      await client.query('BEGIN');
      const ws = await client.query(
        `SELECT env_order_version FROM workspaces WHERE id = $1 FOR UPDATE`,
        [workspaceId]
      );
      if (!ws.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const current = Number(ws.rows[0].env_order_version ?? 1);
      // Lock the workspace's rows in a stable order, then re-read them under the lock
      const res = await client.query(
        `SELECT * FROM environments WHERE workspace_id = $1 ORDER BY id FOR UPDATE`,
        [workspaceId]
      );
      if (expectedOrderVersion !== undefined && expectedOrderVersion !== current) {
        const envs = res.rows.map(mapEnvironment).sort((x, y) => x.sortOrder - y.sortOrder);
        throw new OrderVersionConflictError(current, envs);
      }
      const byId = new Map(res.rows.map((row) => [row.id as string, mapEnvironment(row)]));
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
        await client.query(
          `UPDATE environments
           SET sort_order = $2, definition = $3::jsonb, version = $5, updated_at = NOW()
           WHERE id = $1 AND workspace_id = $4`,
          [id, i, JSON.stringify(persistedDefinition(next)), workspaceId, next.version]
        );
        moved.push(id);
      }
      orderVersion = current + 1;
      await client.query(
        `UPDATE workspaces SET env_order_version = $2, updated_at = NOW() WHERE id = $1`,
        [workspaceId, orderVersion]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return {
      environments: await this.listEnvironments(workspaceId),
      envOrderVersion: orderVersion,
      moved
    };
  }

  async getEnvironment(id: string) {
    const res = await getPool().query(
      `SELECT * FROM environments WHERE id = $1`,
      [id]
    );
    if (!res.rowCount) return null;
    return mapEnvironment(res.rows[0]);
  }

  async createEnvironment(
    workspaceId: string,
    input: Partial<EnvironmentDefinition>
  ) {
    const sortOrder =
      typeof input.sortOrder === 'number'
        ? input.sortOrder
        : await this.nextSortOrder(workspaceId);
    const env = createDefaultEnvironment({
      ...input,
      workspaceId,
      sortOrder
    });
    const now = new Date(env.createdAt);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO environments (id, workspace_id, name, port, sort_order, definition, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)`,
        [
          env.id,
          workspaceId,
          env.name,
          env.port,
          env.sortOrder,
          JSON.stringify(persistedDefinition(env)),
          now
        ]
      );
      await this.writeRouteIndex(client, env);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return env;
  }

  /**
   * A6: read-modify-write under a row lock; `expectedVersion` (from If-Match)
   * must equal the stored version or VersionConflictError is thrown.
   * D-1: the route index is rewritten inside the same transaction, so the
   * row and its index commit (or roll back) together and concurrent saves of
   * one environment are serialized by the row lock.
   */
  async updateEnvironment(
    id: string,
    patch: EnvPatch,
    expectedVersion?: number
  ) {
    const client = await getPool().connect();
    let next: EnvironmentDefinition;
    try {
      await client.query('BEGIN');
      const res = await client.query(`SELECT * FROM environments WHERE id = $1 FOR UPDATE`, [id]);
      if (!res.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const current = mapEnvironment(res.rows[0]);
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw new VersionConflictError(current);
      }
      const { version: _ignored, ...rest } = resolvePatch(patch, current);
      next = normalizeEnvironment({
        ...current,
        ...rest,
        id: current.id,
        workspaceId: current.workspaceId,
        updatedAt: new Date().toISOString(),
        version: current.version + 1
      });
      await client.query(
        `UPDATE environments
         SET name = $2, port = $3, sort_order = $4, definition = $5::jsonb, version = $6, updated_at = NOW()
         WHERE id = $1`,
        [id, next.name, next.port, next.sortOrder, JSON.stringify(persistedDefinition(next)), next.version]
      );
      await this.writeRouteIndex(client, next);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return next;
  }

  async deleteEnvironment(id: string) {
    const res = await getPool().query(
      `DELETE FROM environments WHERE id = $1`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * D-1: idempotent route-index rewrite for one environment on the caller's
   * transaction (upsert the current routes, delete the rest). Callers hold the
   * environment row lock, so two writers never interleave here.
   */
  private async writeRouteIndex(client: pg.PoolClient, env: EnvironmentDefinition) {
    if (!env.workspaceId) return;
    const routes = env.routes ?? [];
    const ids: string[] = [];
    for (const route of routes) {
      ids.push(route.id);
      await client.query(
        `INSERT INTO route_index
          (route_id, environment_id, workspace_id, method, path, name, enabled, response_count, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
         ON CONFLICT (environment_id, route_id) DO UPDATE SET
           workspace_id = EXCLUDED.workspace_id,
           method = EXCLUDED.method,
           path = EXCLUDED.path,
           name = EXCLUDED.name,
           enabled = EXCLUDED.enabled,
           response_count = EXCLUDED.response_count,
           updated_at = NOW()`,
        [
          route.id,
          env.id,
          env.workspaceId,
          route.method,
          route.path,
          route.documentation || route.path || '',
          route.enabled !== false,
          route.responses?.length ?? 0
        ]
      );
    }
    await client.query(
      `DELETE FROM route_index WHERE environment_id = $1 AND NOT (route_id = ANY($2::uuid[]))`,
      [env.id, ids]
    );
  }

  /** Rebuild one environment's index under its row lock (boot / repair). */
  async syncRouteIndex(env: EnvironmentDefinition) {
    if (!env.workspaceId) return;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(`SELECT * FROM environments WHERE id = $1 FOR UPDATE`, [env.id]);
      if (res.rowCount) await this.writeRouteIndex(client, mapEnvironment(res.rows[0]));
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Boot repair for environments that have no route rows yet (an upgrade from
   * before the index, or a crashed write). A healthy database reads no documents.
   */
  async repairRouteIndex() {
    const missing = await getPool().query<{ id: string }>(
      `SELECT e.id FROM environments e
       WHERE NOT EXISTS (SELECT 1 FROM route_index r WHERE r.environment_id = e.id)`
    );
    for (const row of missing.rows) {
      const env = await this.getEnvironment(row.id);
      if (env) await this.syncRouteIndex(env);
    }
  }

  async rebuildRouteIndex() {
    const envs = await this.listEnvironments();
    for (const env of envs) {
      await this.syncRouteIndex(env);
    }
  }

  async searchRoutes(query: {
    q?: string;
    workspaceId?: string;
    method?: string;
    limit?: number;
  }) {
    const limit = Math.min(query.limit ?? 100, 500);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query.workspaceId) {
      params.push(query.workspaceId);
      clauses.push(`workspace_id = $${params.length}`);
    }
    if (query.method) {
      params.push(query.method.toUpperCase());
      clauses.push(`method = $${params.length}`);
    }
    if (query.q) {
      params.push(`%${query.q}%`);
      const i = params.length;
      // method is an equality filter above; ILIKE on it cannot use the btree
      // and forced a sequential scan of every route.
      clauses.push(`(path ILIKE $${i} OR name ILIKE $${i})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const res = await getPool().query(
      `SELECT route_id, environment_id, workspace_id, method, path, name, enabled, response_count, updated_at
       FROM route_index ${where}
       ORDER BY updated_at DESC
       LIMIT $${params.length}`,
      params
    );
    return res.rows.map((r) => ({
      routeId: r.route_id,
      environmentId: r.environment_id,
      workspaceId: r.workspace_id,
      method: r.method,
      path: r.path,
      name: r.name,
      enabled: r.enabled,
      responseCount: r.response_count,
      updatedAt: new Date(r.updated_at).toISOString()
    }));
  }

  /** A1: one row per interaction, read back in sequence order. */
  async getCassette(environmentId: string): Promise<CassetteDocument> {
    const res = await getPool().query(
      `SELECT document FROM cassette_interactions
       WHERE environment_id = $1 ORDER BY sequence ASC`,
      [environmentId]
    );
    return normalizeCassette({
      interactions: res.rows.map((r) =>
        typeof r.document === 'string' ? JSON.parse(r.document) : r.document
      )
    });
  }

  /** Drop sequences older than the cap, keeping the newest rows. */
  private async trimCassette(client: pg.PoolClient, environmentId: string) {
    const cap = cassetteMaxRows();
    if (cap <= 0) return;
    await client.query(
      `DELETE FROM cassette_interactions
        WHERE environment_id = $1
          AND sequence IN (
            SELECT sequence FROM cassette_interactions
            WHERE environment_id = $1
            ORDER BY sequence DESC
            OFFSET $2
          )`,
      [environmentId, cap]
    );
  }

  /** Replace the whole cassette atomically (import / upload). */
  async putCassette(environmentId: string, document: CassetteDocument) {
    const doc = normalizeCassette(document);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM cassette_interactions WHERE environment_id = $1`,
        [environmentId]
      );
      if (doc.interactions.length) {
        await client.query(
          `INSERT INTO cassette_interactions (environment_id, sequence, document)
           SELECT $1, x.sequence, x.document
           FROM jsonb_to_recordset($2::jsonb) AS x(sequence int, document jsonb)`,
          [
            environmentId,
            JSON.stringify(doc.interactions.map((interaction) => ({
              sequence: interaction.sequence,
              document: interaction
            })))
          ]
        );
      }
      await this.trimCassette(client, environmentId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return doc;
  }

  /**
   * A2 / EN-42: append one recorded interaction. The fence row is locked
   * FOR SHARE in the same transaction as the insert. A write with no token,
   * or with an older token, is rejected once any owner has advanced the fence.
   * advanceFence's upsert needs that row exclusively, so it waits until this
   * append commits or rolls back.
   */
  async appendCassetteInteraction(
    environmentId: string,
    interaction: CassetteInteraction,
    fence?: number
  ) {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const fenceRow = await client.query(
        `SELECT token FROM environment_fences WHERE environment_id = $1 FOR SHARE`,
        [environmentId]
      );
      const current = fenceRow.rows[0] ? Number(fenceRow.rows[0].token) : undefined;
      if (current !== undefined && (fence === undefined || current > fence)) {
        await client.query('ROLLBACK');
        throw new StaleFenceError(environmentId, fence ?? current);
      }
      await client.query(
        `INSERT INTO cassette_interactions (environment_id, sequence, document)
         VALUES ($1, $2, $3::jsonb)`,
        [environmentId, interaction.sequence, JSON.stringify(interaction)]
      );
      await this.trimCassette(client, environmentId);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** A2: a new owner records its token before serving. Never moves backwards. */
  async advanceFence(environmentId: string, token: number, owner: string) {
    const res = await getPool().query(
      `INSERT INTO environment_fences (environment_id, token, owner)
       VALUES ($1, $2, $3)
       ON CONFLICT (environment_id) DO UPDATE
         SET token = GREATEST(environment_fences.token, EXCLUDED.token),
             owner = CASE WHEN EXCLUDED.token >= environment_fences.token
                          THEN EXCLUDED.owner ELSE environment_fences.owner END,
             updated_at = NOW()
       RETURNING token`,
      [environmentId, token, owner]
    );
    const stored = Number(res.rows[0]?.token ?? token);
    if (stored > token) throw new StaleFenceError(environmentId, token);
    return stored;
  }

  /** H-7: read or create a named deployment secret (first writer wins). */
  async instanceSecret(name: string, create: () => string): Promise<string> {
    await getPool().query(
      `INSERT INTO instance_secrets (name, value) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`,
      [name, create()]
    );
    const res = await getPool().query(`SELECT value FROM instance_secrets WHERE name = $1`, [name]);
    return String(res.rows[0].value);
  }

  async clearCassette(environmentId: string) {
    await getPool().query(`DELETE FROM cassette_interactions WHERE environment_id = $1`, [
      environmentId
    ]);
  }

  async setWorkspaceEgressAllowList(id: string, hosts: string[]) {
    const res = await getPool().query(
      `UPDATE workspaces SET egress_allow_list = $2::jsonb, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id, JSON.stringify(hosts)]
    );
    return res.rows[0] ? mapWorkspace(res.rows[0]) : null;
  }

  async getEnvToken(environmentId: string) {
    const res = await getPool().query(
      `SELECT environment_id, token_hash, token_prefix, created_at
       FROM environment_tokens WHERE environment_id = $1`,
      [environmentId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      environmentId: row.environment_id as string,
      tokenHash: row.token_hash as string,
      tokenPrefix: row.token_prefix as string,
      createdAt: new Date(row.created_at).toISOString()
    };
  }

  async setEnvToken(environmentId: string, tokenHash: string, tokenPrefix: string) {
    await getPool().query(
      `INSERT INTO environment_tokens (environment_id, token_hash, token_prefix, created_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (environment_id) DO UPDATE
       SET token_hash = EXCLUDED.token_hash, token_prefix = EXCLUDED.token_prefix,
           updated_at = NOW()`,
      [environmentId, tokenHash, tokenPrefix]
    );
  }
}
