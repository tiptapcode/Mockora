import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { scopesAllowedForRole, type ApiKeyRecord, type ApiTokenScope, type AuthRole } from '@mockora/shared';
import { databaseEnabled, getPool } from '../db/pool.js';
import { log } from '../ops/logger.js';
import { authRequiredSetting, settingStr } from '../config.js';

export type AuthenticatedKey = ApiKeyRecord & { keyHash: string };
export type KeyKind = NonNullable<ApiKeyRecord['kind']>;

function hashKey(raw: string) {
  return createHash('sha256').update(raw).digest('hex');
}

function mapRow(row: any): AuthenticatedKey {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    role: row.role,
    organizationId: row.organization_id ?? null,
    workspaceId: row.workspace_id ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    lastUsedAt: row.last_used_at
      ? new Date(row.last_used_at).toISOString()
      : null,
    kind: row.kind ?? 'api-key',
    scopes: Array.isArray(row.scopes) ? row.scopes : null,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    createdBy: row.created_by ?? null,
    keyHash: row.key_hash ?? ''
  };
}

function publicView(key: AuthenticatedKey): ApiKeyRecord {
  const { keyHash: _, ...rest } = key;
  return rest;
}

const RANK = { viewer: 1, editor: 2, admin: 3 } as const;

function minRole(a: AuthRole, b: AuthRole): AuthRole {
  return RANK[a] <= RANK[b] ? a : b;
}

/** D3: how long another instance may serve a stale creator role / disabled flag. */
const CREATOR_CACHE_MS = 30_000;

export type PrincipalState = {
  role: AuthRole | null;
  disabled: boolean;
  /** N5: the role was set by an admin; a login claim never changes it. */
  adminSet: boolean;
  /** N6: sessions issued before this (ms) are revoked. */
  sessionsRevokedAt: number | null;
};

const SELECT_PRINCIPAL = `SELECT principal, role, disabled, admin_set, sessions_revoked_at FROM principal_roles`;

function principalRow(r: Record<string, unknown>): PrincipalState {
  return {
    role: (r.role as AuthRole) ?? null,
    disabled: Boolean(r.disabled),
    adminSet: Boolean(r.admin_set),
    sessionsRevokedAt: r.sessions_revoked_at ? new Date(r.sessions_revoked_at as string).getTime() : null
  };
}

/** D9: issued legacy keys (role-only, no scopes, no audit). */
export function isLegacyIssuedKey(raw: string | null | undefined) {
  if (typeof raw !== 'string' || !raw.startsWith('mkr_')) return false;
  // The deployment's bootstrap admin key (MOCKORA_ADMIN_API_KEY) is not an
  // issued key and keeps full management access whatever its shape.
  const bootstrap = settingStr('MOCKORA_ADMIN_API_KEY');
  if (!bootstrap) return true;
  const a = createHash('sha256').update(raw).digest();
  const b = createHash('sha256').update(bootstrap).digest();
  return !timingSafeEqual(a, b);
}

/**
 * Auth store: Postgres when available, otherwise in-memory (desktop / file mode).
 * Enable enforcement with MOCKORA_AUTH_REQUIRED=true or by seeding MOCKORA_ADMIN_API_KEY.
 *
 * MCP M3: the same table holds personal API tokens (kind `personal`: scopes,
 * expiry, creator, one workspace). The desktop local token (M6) lives in
 * `local`, outside `memory`, so writing it never switches auth enforcement on.
 */
export class ApiKeyStore {
  private memory = new Map<string, AuthenticatedKey>(); // hash -> record
  private local = new Map<string, AuthenticatedKey>(); // desktop token (M6)
  /** M-T9 / D3: current role and disabled flag of each principal that created a token. */
  private principals = new Map<string, PrincipalState>();
  /** D3: Postgres lookups are cached for at most CREATOR_CACHE_MS. */
  private principalCache = new Map<string, { at: number; state: PrincipalState | null }>();
  /** R3-1: told after a credential stops working (revoke, cascade, disable). */
  private revokedListeners: (() => void)[] = [];
  /** H1: file-backed mode keeps principal roles and disables in principals.json (0600). */
  private principalsFile: string | null = null;
  private principalsWrite: Promise<void> = Promise.resolve();

  onRevoked(fn: () => void) {
    this.revokedListeners.push(fn);
  }

  private revoked() {
    for (const fn of this.revokedListeners) {
      try {
        fn();
      } catch (err) {
        log.warn('auth.revoked_listener_failed', { error: String((err as Error)?.message ?? err) });
      }
    }
  }

  /**
   * D2: only configuration switches auth on. What is in the key store never
   * does (creating a key or token in desktop mode must not lock Studio out).
   */
  authRequired() {
    return authRequiredSetting();
  }

  async init(opts: { dataDir?: string } = {}) {
    const admin = settingStr('MOCKORA_ADMIN_API_KEY');
    if (admin) {
      await this.ensureSeedKey('admin-bootstrap', admin, 'admin');
    }
    if (!databaseEnabled() && opts.dataDir) {
      this.principalsFile = path.join(opts.dataDir, 'principals.json');
      await this.loadPrincipals();
    }
    if (databaseEnabled()) {
      const roles = await getPool().query(SELECT_PRINCIPAL);
      for (const r of roles.rows) this.principals.set(r.principal, principalRow(r));
      log.info('api_keys.ready', { mode: 'postgres', authRequired: this.authRequired() });
    } else {
      log.info('api_keys.ready', {
        mode: 'memory',
        count: this.memory.size,
        authRequired: this.authRequired()
      });
    }
  }

  private async ensureSeedKey(name: string, raw: string, role: AuthRole) {
    const existing = await this.verify(raw);
    if (existing) return existing;
    // The bootstrap key's id is derived from the key itself, so in file mode
    // (keys kept in memory) it is the same after every restart and what it
    // created (invitations, tokens) still resolves to `key:<id>`.
    return this.create({ name, role, rawKey: raw, id: bootstrapKeyId(raw) });
  }

  async list(filter: { kind?: KeyKind; createdBy?: string } = {}): Promise<ApiKeyRecord[]> {
    let all: AuthenticatedKey[];
    if (databaseEnabled()) {
      const res = await getPool().query(
        `SELECT id, name, key_prefix, role, organization_id, workspace_id, created_at,
                last_used_at, kind, scopes, expires_at, created_by
         FROM api_keys
         WHERE ($1::text IS NULL OR kind = $1)
           AND ($2::text IS NULL OR created_by = $2)
         ORDER BY created_at DESC
         LIMIT 500`,
        [filter.kind ?? null, filter.createdBy ?? null]
      );
      all = res.rows.map(mapRow);
    } else {
      all = [...this.memory.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    return all
      .filter((k) => !filter.kind || (k.kind ?? 'api-key') === filter.kind)
      .filter((k) => !filter.createdBy || k.createdBy === filter.createdBy)
      .map((k) => this.withEffectiveRole(k))
      .map(publicView);
  }

  async get(id: string): Promise<ApiKeyRecord | null> {
    if (databaseEnabled()) {
      const res = await getPool().query(`SELECT * FROM api_keys WHERE id = $1`, [id]);
      return res.rowCount ? publicView(mapRow(res.rows[0])) : null;
    }
    for (const rec of this.memory.values()) if (rec.id === id) return publicView(rec);
    return null;
  }

  async create(input: {
    name: string;
    role?: AuthRole;
    organizationId?: string | null;
    workspaceId?: string | null;
    rawKey?: string;
    /** Only for the bootstrap key (a stable, derived id). */
    id?: string;
    kind?: KeyKind;
    scopes?: ApiTokenScope[] | null;
    expiresAt?: string | null;
    createdBy?: string | null;
  }) {
    const kind: KeyKind = input.kind ?? 'api-key';
    const prefix = kind === 'api-key' ? 'mkr_' : 'mkt_';
    const raw = input.rawKey || `${prefix}${randomBytes(24).toString('base64url')}`;
    const keyHash = hashKey(raw);
    const keyPrefix = raw.slice(0, 10);
    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const role: AuthRole = input.role ?? 'editor';
    const record: AuthenticatedKey = {
      id,
      name: input.name,
      keyPrefix,
      role,
      organizationId: input.organizationId ?? null,
      workspaceId: input.workspaceId ?? null,
      createdAt: now,
      lastUsedAt: null,
      kind,
      scopes: input.scopes ?? null,
      expiresAt: input.expiresAt ?? null,
      createdBy: input.createdBy ?? null,
      keyHash
    };

    if (kind === 'desktop') {
      // M6: never persisted in the key table; only the 0600 file holds it
      for (const [hash, rec] of this.local) if (rec.kind === 'desktop') this.local.delete(hash);
      this.local.set(keyHash, record);
    } else if (databaseEnabled()) {
      await getPool().query(
        `INSERT INTO api_keys
          (id, name, key_prefix, key_hash, role, organization_id, workspace_id, created_at,
           kind, scopes, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          id,
          record.name,
          keyPrefix,
          keyHash,
          role,
          record.organizationId,
          record.workspaceId,
          new Date(now),
          kind,
          record.scopes,
          record.expiresAt ? new Date(record.expiresAt) : null,
          record.createdBy
        ]
      );
    } else {
      this.memory.set(keyHash, record);
    }

    return { key: publicView(record), secret: raw };
  }

  /**
   * Revoke a key or token. D3: revoking a key also revokes every personal
   * token that key created, at once (cascade).
   */
  async revoke(id: string) {
    let found = false;
    if (databaseEnabled()) {
      const res = await getPool().query(`DELETE FROM api_keys WHERE id = $1`, [id]);
      found = (res.rowCount ?? 0) > 0;
    } else {
      for (const [hash, rec] of this.memory) {
        if (rec.id === id) {
          this.memory.delete(hash);
          found = true;
          break;
        }
      }
    }
    if (found) await this.revokeCreatedBy(`key:${id}`, false);
    if (found) this.revoked();
    return found;
  }

  /** D3: revoke every personal token a principal created. Returns how many. */
  async revokeCreatedBy(principal: string, notify = true): Promise<number> {
    this.principalCache.delete(principal);
    let n = 0;
    if (databaseEnabled()) {
      const res = await getPool().query(`DELETE FROM api_keys WHERE kind = 'personal' AND created_by = $1`, [principal]);
      n = res.rowCount ?? 0;
    } else {
      for (const [hash, rec] of this.memory) {
        if (rec.kind === 'personal' && rec.createdBy === principal) {
          this.memory.delete(hash);
          n++;
        }
      }
    }
    if (notify) this.revoked();
    return n;
  }

  /** D3: admin role change for an issued key; its tokens narrow on the next request. */
  async setKeyRole(id: string, role: AuthRole): Promise<boolean> {
    let found = false;
    if (databaseEnabled()) {
      const res = await getPool().query(`UPDATE api_keys SET role = $2 WHERE id = $1 AND kind = 'api-key'`, [id, role]);
      found = (res.rowCount ?? 0) > 0;
    } else {
      for (const rec of this.memory.values()) {
        if (rec.id === id && (rec.kind ?? 'api-key') === 'api-key') {
          rec.role = role;
          found = true;
        }
      }
    }
    if (found) await this.setPrincipal(`key:${id}`, { role });
    return found;
  }

  private async loadPrincipals() {
    if (!this.principalsFile) return;
    let raw: string;
    try {
      raw = await readFile(this.principalsFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    // a corrupt file must not silently re-enable anyone: refuse to start
    const parsed = JSON.parse(raw) as { principals?: Record<string, PrincipalState> };
    for (const [principal, st] of Object.entries(parsed.principals ?? {})) {
      this.principals.set(principal, {
        role: st.role === 'admin' || st.role === 'editor' || st.role === 'viewer' ? st.role : null,
        disabled: Boolean(st.disabled),
        adminSet: Boolean(st.adminSet),
        sessionsRevokedAt: typeof st.sessionsRevokedAt === 'number' ? st.sessionsRevokedAt : null
      });
    }
  }

  /** H1: atomic write (tmp + rename, 0600), one at a time. */
  private persistPrincipals(): Promise<void> {
    const file = this.principalsFile;
    if (!file || databaseEnabled()) return Promise.resolve();
    const snapshot = JSON.stringify({ version: 1, principals: Object.fromEntries(this.principals) }, null, 2);
    this.principalsWrite = this.principalsWrite.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, file);
    });
    return this.principalsWrite;
  }

  /**
   * D3 / N5 / N6: record an admin role change or disable for a principal
   * (session or key). An admin-set role is the source of truth from then on.
   * Disabling rejects the principal's own key and sessions (sessions issued
   * before now stay revoked) and revokes every token it created.
   */
  async setPrincipal(principal: string, change: { role?: AuthRole; disabled?: boolean }) {
    const prev = (await this.principalState(principal, true)) ?? {
      role: null,
      disabled: false,
      adminSet: false,
      sessionsRevokedAt: null
    };
    const next: PrincipalState = {
      role: change.role ?? prev.role,
      disabled: change.disabled ?? prev.disabled,
      adminSet: prev.adminSet || change.role !== undefined,
      sessionsRevokedAt: change.disabled ? Date.now() : prev.sessionsRevokedAt
    };
    this.principals.set(principal, next);
    this.principalCache.delete(principal);
    await this.persistPrincipals();
    if (databaseEnabled()) {
      await getPool().query(
        `INSERT INTO principal_roles (principal, role, disabled, admin_set, sessions_revoked_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (principal) DO UPDATE SET role = EXCLUDED.role, disabled = EXCLUDED.disabled,
           admin_set = EXCLUDED.admin_set, sessions_revoked_at = EXCLUDED.sessions_revoked_at, updated_at = NOW()`,
        [
          principal,
          next.role,
          next.disabled,
          next.adminSet,
          next.sessionsRevokedAt ? new Date(next.sessionsRevokedAt) : null
        ]
      );
    }
    if (next.disabled) await this.revokeCreatedBy(principal);
    return next;
  }

  /** D3: current role / disabled flag of a principal (cached ≤ 30 s in Postgres mode). */
  async principalState(principal: string, fresh = false): Promise<PrincipalState | null> {
    if (!databaseEnabled()) return this.principals.get(principal) ?? null;
    const hit = this.principalCache.get(principal);
    if (!fresh && hit && Date.now() - hit.at < CREATOR_CACHE_MS) return hit.state;
    const res = await getPool().query(`${SELECT_PRINCIPAL} WHERE principal = $1`, [principal]);
    const state: PrincipalState | null = res.rowCount ? principalRow(res.rows[0]) : null;
    this.principalCache.set(principal, { at: Date.now(), state });
    return state;
  }

  /**
   * D3: the creator behind a personal token. A `key:<id>` creator must still
   * exist (its current role counts); any other principal must not be disabled.
   * `null` means inactive: the token is rejected.
   */
  private async creatorRole(createdBy: string): Promise<{ role: AuthRole | null } | null> {
    if (createdBy.startsWith('key:')) {
      const keyId = createdBy.slice(4);
      const creator = await this.get(keyId);
      if (!creator || creator.kind === 'personal') return null;
      if (creator.expiresAt && Date.parse(creator.expiresAt) <= Date.now()) return null;
      const state = await this.principalState(createdBy);
      if (state?.disabled) return null;
      return { role: creator.role };
    }
    const state = await this.principalState(createdBy);
    if (state?.disabled) return null;
    return { role: state?.role ?? null };
  }

  /**
   * M-T9 / N5: the role a principal acts with. The first claim (session /
   * OIDC role, or the creating key's role) seeds the stored role. After that a
   * claim can only LOWER it (the lower role is stored, so a later higher claim
   * stays capped); raising happens only through the admin API. An admin-set
   * role is never rewritten by a claim, but a lower claim still caps the
   * effective role of that request. Returns the effective role.
   */
  async notePrincipalRole(principal: string, claim: AuthRole): Promise<AuthRole> {
    const prev = await this.principalState(principal);
    if (prev?.role && (prev.adminSet || RANK[prev.role] <= RANK[claim])) return minRole(prev.role, claim);
    const stored = prev?.role ? minRole(prev.role, claim) : claim;
    this.principals.set(principal, {
      role: stored,
      disabled: prev?.disabled ?? false,
      adminSet: prev?.adminSet ?? false,
      sessionsRevokedAt: prev?.sessionsRevokedAt ?? null
    });
    this.principalCache.delete(principal);
    if (databaseEnabled()) {
      // Atomic: seed when unset, otherwise only ever lower; never touch a row an
      // admin set (another instance may have just written either).
      const res = await getPool()
        .query(
          `INSERT INTO principal_roles (principal, role, updated_at) VALUES ($1, $2, NOW())
           ON CONFLICT (principal) DO UPDATE SET
             role = CASE
               WHEN principal_roles.role IS NULL THEN EXCLUDED.role
               WHEN array_position(ARRAY['viewer','editor','admin'], EXCLUDED.role)
                  < array_position(ARRAY['viewer','editor','admin'], principal_roles.role) THEN EXCLUDED.role
               ELSE principal_roles.role
             END,
             updated_at = NOW()
           WHERE principal_roles.admin_set = false
           RETURNING role`,
          [principal, claim]
        )
        .catch((err) => {
          log.warn('principal_roles.write_failed', { error: String(err?.message ?? err) });
          return null;
        });
      if (res?.rowCount) return minRole(res.rows[0].role as AuthRole, claim);
      if (res) {
        const state = await this.principalState(principal, true);
        if (state?.role) return minRole(state.role, claim);
      }
      return stored;
    }
    await this.persistPrincipals();
    return stored;
  }

  /** List view: the role capped by the creator role last recorded (no I/O). */
  private withEffectiveRole(key: AuthenticatedKey): AuthenticatedKey {
    if (key.kind !== 'personal' || !key.createdBy) return key;
    const creatorRole = this.principals.get(key.createdBy)?.role;
    return creatorRole ? { ...key, role: minRole(key.role, creatorRole) } : key;
  }

  /**
   * D3 / M-T9: effective scopes = token scopes ∩ what the creator's CURRENT
   * role allows. An inactive creator (revoked key, disabled user) → null (401).
   */
  private async effective(key: AuthenticatedKey): Promise<AuthenticatedKey | null> {
    if (key.kind !== 'personal') return key;
    if (!key.createdBy) return null;
    const creator = await this.creatorRole(key.createdBy);
    if (!creator) return null;
    const role = creator.role ? minRole(key.role, creator.role) : key.role;
    const allowed = scopesAllowedForRole(role);
    return { ...key, role, scopes: (key.scopes ?? []).filter((s) => allowed.includes(s)) };
  }

  async verify(raw: string | undefined | null): Promise<ApiKeyRecord | null> {
    if (!raw) return null;
    const keyHash = hashKey(raw);
    let record: AuthenticatedKey | null = this.local.get(keyHash) ?? null;

    if (!record && databaseEnabled()) {
      const res = await getPool().query(
        // N6: the key's own disabled flag comes in the same query (no cache), so a
        // disable on another instance applies at once
        `SELECT k.*, pr.disabled AS principal_disabled
           FROM api_keys k LEFT JOIN principal_roles pr ON pr.principal = 'key:' || k.id
          WHERE k.key_hash = $1 LIMIT 1`,
        [keyHash]
      );
      if (!res.rowCount) return null;
      if (res.rows[0].principal_disabled) return null;
      record = mapRow(res.rows[0]);
      void getPool().query(
        `UPDATE api_keys SET last_used_at = NOW() WHERE id = $1`,
        [record.id]
      );
    } else if (!record) {
      record = this.memory.get(keyHash) ?? null;
    }
    if (!record) return null;
    // M-T8: an expired token is rejected like a revoked one (401)
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) return null;
    // A personal token whose workspace was deleted (FK SET NULL) must not
    // silently become unscoped
    if (record.kind === 'personal' && !record.workspaceId) return null;
    // N6: a disabled key is rejected like a revoked one
    if (!databaseEnabled() && record.kind !== 'personal' && record.kind !== 'desktop') {
      const state = await this.principalState(`key:${record.id}`);
      if (state?.disabled) return null;
    }
    const eff = await this.effective(record);
    if (!eff) return null;
    if (!databaseEnabled()) record.lastUsedAt = new Date().toISOString();
    return publicView(eff);
  }
}

export function extractBearer(req: {
  headers: Record<string, unknown>;
}): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  const alt = req.headers['x-mockora-key'];
  if (typeof alt === 'string') return alt.trim();
  return null;
}

export function roleAtLeast(role: AuthRole, needed: AuthRole) {
  return RANK[role] >= RANK[needed];
}

/**
 * Stable principal id for the bootstrap admin key: an HMAC of a fixed label
 * keyed by the key, shaped as a v4-style UUID. One-way, so the id reveals
 * nothing about the key.
 */
export function bootstrapKeyId(raw: string): string {
  const b = createHmac('sha256', raw).update('mockora:bootstrap-admin-principal:v1').digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
