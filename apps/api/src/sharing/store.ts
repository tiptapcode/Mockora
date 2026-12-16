import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  invitationStatus,
  type Invitation,
  type ResourceMember,
  type ShareResourceType,
  type ShareRole
} from '@mockora/shared';
import { databaseEnabled, getPool } from '../db/pool.js';

/**
 * SH-1 / SH-2: invitations and resource members. Postgres in server mode
 * (shared by every instance); otherwise a JSON file in the data dir.
 * Only the token hash is ever stored.
 */
export type InvitationRow = Omit<Invitation, 'status'> & { tokenHash: string };

export type NewInvitation = {
  organizationId: string | null;
  workspaceId: string | null;
  resourceType: ShareResourceType;
  resourceId: string;
  environmentId: string | null;
  email: string;
  role: ShareRole;
  invitedBy: string;
  inviterName: string | null;
  tokenHash: string;
  expiresAt: string;
};

export type ResourceKey = { resourceType: ShareResourceType; resourceId: string };

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

function rowToInvitation(r: Record<string, unknown>): InvitationRow {
  return {
    id: String(r.id),
    organizationId: (r.organization_id as string) ?? null,
    workspaceId: (r.workspace_id as string) ?? null,
    resourceType: r.resource_type as ShareResourceType,
    resourceId: String(r.resource_id),
    environmentId: (r.environment_id as string) ?? null,
    email: String(r.email),
    role: r.role as ShareRole,
    invitedBy: String(r.invited_by),
    inviterName: (r.inviter_name as string) ?? null,
    createdAt: iso(r.created_at)!,
    expiresAt: iso(r.expires_at)!,
    acceptedAt: iso(r.accepted_at),
    acceptedBy: (r.accepted_by as string) ?? null,
    revokedAt: iso(r.revoked_at),
    sentCount: Number(r.sent_count ?? 0),
    tokenHash: String(r.token_hash)
  };
}

function rowToMember(r: Record<string, unknown>): ResourceMember {
  return {
    resourceType: r.resource_type as ShareResourceType,
    resourceId: String(r.resource_id),
    principal: String(r.principal),
    email: (r.email as string) ?? null,
    environmentId: (r.environment_id as string) ?? null,
    workspaceId: (r.workspace_id as string) ?? null,
    organizationId: (r.organization_id as string) ?? null,
    role: r.role as ShareRole,
    addedBy: (r.added_by as string) ?? null,
    createdAt: iso(r.created_at)!
  };
}

/** The public view: no hash, plus the derived status. */
export function publicInvitation(row: InvitationRow, now = Date.now()): Invitation {
  const { tokenHash: _, ...rest } = row;
  return { ...rest, status: invitationStatus(rest, now) };
}

const RANK: Record<ShareRole, number> = { viewer: 1, editor: 2 };
export function higherShareRole(a: ShareRole | null, b: ShareRole | null): ShareRole | null {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

const isOpen = (i: InvitationRow) => !i.acceptedAt && !i.revokedAt;

type FileShape = { invitations: InvitationRow[]; members: ResourceMember[] };

export class SharingStore {
  private file: string | null = null;
  private data: FileShape = { invitations: [], members: [] };
  private writing: Promise<unknown> = Promise.resolve();

  async init(dataDir: string | null) {
    if (databaseEnabled() || !dataDir) return;
    this.file = path.join(dataDir, 'sharing.json');
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as Partial<FileShape>;
      this.data = {
        invitations: Array.isArray(parsed.invitations) ? parsed.invitations : [],
        members: Array.isArray(parsed.members) ? parsed.members : []
      };
    } catch {
      /* first run */
    }
  }

  private async persist() {
    if (!this.file) return;
    const file = this.file;
    const text = JSON.stringify(this.data);
    const run = this.writing.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, file);
    });
    this.writing = run.catch(() => undefined);
    await run;
  }

  /**
   * Creates the invitation, or returns the open one for the same resource
   * and email (idempotent). An open invitation that has expired is closed
   * first, so a fresh one can be issued.
   */
  async createOrGet(input: NewInvitation): Promise<{ row: InvitationRow; created: boolean }> {
    if (databaseEnabled()) {
      const pool = getPool();
      await pool.query(
        `UPDATE invitations SET revoked_at = NOW()
          WHERE resource_type = $1 AND resource_id = $2 AND lower(email) = lower($3)
            AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at <= NOW()`,
        [input.resourceType, input.resourceId, input.email]
      );
      const ins = await pool.query(
        `INSERT INTO invitations (id, organization_id, workspace_id, resource_type, resource_id, environment_id,
                                  email, role, token_hash, bind_email, invited_by, inviter_name, expires_at, sent_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,0)
         ON CONFLICT DO NOTHING RETURNING *`,
        [randomUUID(), input.organizationId, input.workspaceId, input.resourceType, input.resourceId, input.environmentId,
          input.email, input.role, input.tokenHash, true, input.invitedBy, input.inviterName, new Date(input.expiresAt)]
      );
      if (ins.rowCount) return { row: rowToInvitation(ins.rows[0]), created: true };
      const cur = await pool.query(
        `SELECT * FROM invitations WHERE resource_type = $1 AND resource_id = $2 AND lower(email) = lower($3)
            AND accepted_at IS NULL AND revoked_at IS NULL LIMIT 1`,
        [input.resourceType, input.resourceId, input.email]
      );
      return { row: rowToInvitation(cur.rows[0]), created: false };
    }
    const now = Date.now();
    for (const i of this.data.invitations) {
      if (isOpen(i) && i.resourceType === input.resourceType && i.resourceId === input.resourceId && i.email === input.email && Date.parse(i.expiresAt) <= now) {
        i.revokedAt = new Date(now).toISOString();
      }
    }
    const open = this.data.invitations.find(
      (i) => isOpen(i) && i.resourceType === input.resourceType && i.resourceId === input.resourceId && i.email === input.email
    );
    if (open) return { row: { ...open }, created: false };
    const row: InvitationRow = {
      id: randomUUID(),
      organizationId: input.organizationId,
      workspaceId: input.workspaceId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      environmentId: input.environmentId,
      email: input.email,
      role: input.role,
      invitedBy: input.invitedBy,
      inviterName: input.inviterName,
      createdAt: new Date(now).toISOString(),
      expiresAt: input.expiresAt,
      acceptedAt: null,
      acceptedBy: null,
      revokedAt: null,
      sentCount: 0,
      tokenHash: input.tokenHash
    };
    this.data.invitations.push(row);
    await this.persist();
    return { row: { ...row }, created: true };
  }

  async list(resource?: ResourceKey): Promise<InvitationRow[]> {
    if (databaseEnabled()) {
      const res = resource
        ? await getPool().query(
            `SELECT * FROM invitations WHERE resource_type = $1 AND resource_id = $2 ORDER BY created_at DESC LIMIT 500`,
            [resource.resourceType, resource.resourceId]
          )
        : await getPool().query(`SELECT * FROM invitations ORDER BY created_at DESC LIMIT 500`);
      return res.rows.map(rowToInvitation);
    }
    return this.data.invitations
      .filter((i) => !resource || (i.resourceType === resource.resourceType && i.resourceId === resource.resourceId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 500)
      .map((i) => ({ ...i }));
  }

  async get(id: string): Promise<InvitationRow | null> {
    if (databaseEnabled()) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
      const res = await getPool().query(`SELECT * FROM invitations WHERE id = $1`, [id]);
      return res.rowCount ? rowToInvitation(res.rows[0]) : null;
    }
    const i = this.data.invitations.find((x) => x.id === id);
    return i ? { ...i } : null;
  }

  async findByHash(tokenHash: string): Promise<InvitationRow | null> {
    if (databaseEnabled()) {
      const res = await getPool().query(`SELECT * FROM invitations WHERE token_hash = $1`, [tokenHash]);
      return res.rowCount ? rowToInvitation(res.rows[0]) : null;
    }
    const i = this.data.invitations.find((x) => x.tokenHash === tokenHash);
    return i ? { ...i } : null;
  }

  /** Closes an open invitation. False when it is not open. */
  async revoke(id: string): Promise<boolean> {
    if (databaseEnabled()) {
      const res = await getPool().query(
        `UPDATE invitations SET revoked_at = NOW() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [id]
      );
      return Boolean(res.rowCount);
    }
    const i = this.data.invitations.find((x) => x.id === id && isOpen(x));
    if (!i) return false;
    i.revokedAt = new Date().toISOString();
    await this.persist();
    return true;
  }

  /** Resend: a new token (the old link stops working) and a new expiry. */
  async rotate(id: string, tokenHash: string, expiresAt: string): Promise<InvitationRow | null> {
    if (databaseEnabled()) {
      const res = await getPool().query(
        `UPDATE invitations SET token_hash = $2, expires_at = $3
          WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING *`,
        [id, tokenHash, new Date(expiresAt)]
      );
      return res.rowCount ? rowToInvitation(res.rows[0]) : null;
    }
    const i = this.data.invitations.find((x) => x.id === id && isOpen(x));
    if (!i) return null;
    i.tokenHash = tokenHash;
    i.expiresAt = expiresAt;
    await this.persist();
    return { ...i };
  }

  async noteSent(id: string) {
    if (databaseEnabled()) {
      await getPool().query(`UPDATE invitations SET sent_count = sent_count + 1 WHERE id = $1`, [id]);
      return;
    }
    const i = this.data.invitations.find((x) => x.id === id);
    if (i) {
      i.sentCount += 1;
      await this.persist();
    }
  }

  /**
   * Single use: marks the invitation accepted by `principal` only if it is
   * still open and unexpired (one winner across instances), and adds the
   * member in the same transaction.
   */
  async accept(id: string, principal: string, member: Omit<ResourceMember, 'createdAt' | 'principal'>): Promise<InvitationRow | null> {
    if (databaseEnabled()) {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const res = await client.query(
          `UPDATE invitations SET accepted_at = NOW(), accepted_by = $2
            WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() RETURNING *`,
          [id, principal]
        );
        if (!res.rowCount) {
          await client.query('ROLLBACK');
          return null;
        }
        await client.query(
          `INSERT INTO resource_members (resource_type, resource_id, principal, email, environment_id, workspace_id,
                                         organization_id, role, added_by, invitation_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (resource_type, resource_id, principal) DO UPDATE
             SET role = CASE WHEN resource_members.role = 'editor' THEN 'editor' ELSE EXCLUDED.role END,
                 email = COALESCE(EXCLUDED.email, resource_members.email),
                 updated_at = NOW()`,
          [member.resourceType, member.resourceId, principal, member.email, member.environmentId, member.workspaceId,
            member.organizationId, member.role, member.addedBy, id]
        );
        await client.query('COMMIT');
        return rowToInvitation(res.rows[0]);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }
    const i = this.data.invitations.find((x) => x.id === id);
    if (!i || !isOpen(i) || Date.parse(i.expiresAt) <= Date.now()) return null;
    i.acceptedAt = new Date().toISOString();
    i.acceptedBy = principal;
    const existing = this.data.members.find(
      (m) => m.resourceType === member.resourceType && m.resourceId === member.resourceId && m.principal === principal
    );
    if (existing) {
      existing.role = higherShareRole(existing.role, member.role)!;
      existing.email = member.email ?? existing.email;
    } else {
      this.data.members.push({ ...member, principal, createdAt: new Date().toISOString() });
    }
    await this.persist();
    return { ...i };
  }

  async members(resource: ResourceKey): Promise<ResourceMember[]> {
    if (databaseEnabled()) {
      const res = await getPool().query(
        `SELECT * FROM resource_members WHERE resource_type = $1 AND resource_id = $2 ORDER BY created_at`,
        [resource.resourceType, resource.resourceId]
      );
      return res.rows.map(rowToMember);
    }
    return this.data.members
      .filter((m) => m.resourceType === resource.resourceType && m.resourceId === resource.resourceId)
      .map((m) => ({ ...m }));
  }

  /** U10: every share, for Settings → Members & invites (admins). */
  async allMembers(): Promise<ResourceMember[]> {
    if (databaseEnabled()) {
      const res = await getPool().query(
        `SELECT * FROM resource_members ORDER BY created_at ASC LIMIT 500`
      );
      return res.rows.map(rowToMember);
    }
    return this.data.members.map((m) => ({ ...m }));
  }

  /** F1: every membership one principal holds (drives what a share-only user may list). */
  async membershipsOf(principal: string): Promise<ResourceMember[]> {
    if (databaseEnabled()) {
      const res = await getPool().query(`SELECT * FROM resource_members WHERE principal = $1 ORDER BY created_at`, [principal]);
      return res.rows.map(rowToMember);
    }
    return this.data.members.filter((m) => m.principal === principal).map((m) => ({ ...m }));
  }

  async member(resource: ResourceKey, principal: string): Promise<ResourceMember | null> {
    return (await this.members(resource)).find((m) => m.principal === principal) ?? null;
  }

  async setMemberRole(resource: ResourceKey, principal: string, role: ShareRole): Promise<boolean> {
    if (databaseEnabled()) {
      const res = await getPool().query(
        `UPDATE resource_members SET role = $4, updated_at = NOW()
          WHERE resource_type = $1 AND resource_id = $2 AND principal = $3`,
        [resource.resourceType, resource.resourceId, principal, role]
      );
      return Boolean(res.rowCount);
    }
    const m = this.data.members.find(
      (x) => x.resourceType === resource.resourceType && x.resourceId === resource.resourceId && x.principal === principal
    );
    if (!m) return false;
    m.role = role;
    await this.persist();
    return true;
  }

  async removeMember(resource: ResourceKey, principal: string): Promise<boolean> {
    if (databaseEnabled()) {
      const res = await getPool().query(
        `DELETE FROM resource_members WHERE resource_type = $1 AND resource_id = $2 AND principal = $3`,
        [resource.resourceType, resource.resourceId, principal]
      );
      return Boolean(res.rowCount);
    }
    const before = this.data.members.length;
    this.data.members = this.data.members.filter(
      (x) => !(x.resourceType === resource.resourceType && x.resourceId === resource.resourceId && x.principal === principal)
    );
    if (this.data.members.length === before) return false;
    await this.persist();
    return true;
  }

  /**
   * Organization delete: drop memberships and revoke open invitations for the org.
   * Postgres also cascades via organization_id FKs; this covers file mode and
   * rows that only stored the id on the resource.
   */
  async removeOrganization(organizationId: string): Promise<{ members: number; invitations: number }> {
    if (databaseEnabled()) {
      const pool = getPool();
      const m = await pool.query(`DELETE FROM resource_members WHERE organization_id = $1::uuid`, [
        organizationId
      ]);
      const i = await pool.query(
        `UPDATE invitations SET revoked_at = NOW()
          WHERE accepted_at IS NULL AND revoked_at IS NULL AND organization_id = $1::uuid`,
        [organizationId]
      );
      return { members: m.rowCount ?? 0, invitations: i.rowCount ?? 0 };
    }
    const before = this.data.members.length;
    this.data.members = this.data.members.filter((m) => m.organizationId !== organizationId);
    let invitations = 0;
    const now = new Date().toISOString();
    for (const inv of this.data.invitations) {
      if (isOpen(inv) && inv.organizationId === organizationId) {
        inv.revokedAt = now;
        invitations++;
      }
    }
    const members = before - this.data.members.length;
    if (members || invitations) await this.persist();
    return { members, invitations };
  }

  /**
   * Workspace delete: drop memberships and revoke open invitations for the
   * workspace itself (environment rows go through removeResources / FK cascade).
   */
  async removeWorkspace(workspaceId: string): Promise<{ members: number; invitations: number }> {
    if (databaseEnabled()) {
      const pool = getPool();
      const m = await pool.query(
        `DELETE FROM resource_members
          WHERE (resource_type = 'workspace' AND resource_id = $1)
             OR workspace_id = $1::uuid`,
        [workspaceId]
      );
      const i = await pool.query(
        `UPDATE invitations SET revoked_at = NOW()
          WHERE accepted_at IS NULL AND revoked_at IS NULL
            AND ((resource_type = 'workspace' AND resource_id = $1) OR workspace_id = $1::uuid)`,
        [workspaceId]
      );
      return { members: m.rowCount ?? 0, invitations: i.rowCount ?? 0 };
    }
    const before = this.data.members.length;
    this.data.members = this.data.members.filter(
      (m) =>
        !(
          (m.resourceType === 'workspace' && m.resourceId === workspaceId) ||
          m.workspaceId === workspaceId
        )
    );
    let invitations = 0;
    const now = new Date().toISOString();
    for (const inv of this.data.invitations) {
      if (
        isOpen(inv) &&
        ((inv.resourceType === 'workspace' && inv.resourceId === workspaceId) ||
          inv.workspaceId === workspaceId)
      ) {
        inv.revokedAt = now;
        invitations++;
      }
    }
    const members = before - this.data.members.length;
    if (members || invitations) await this.persist();
    return { members, invitations };
  }

  /**
   * Decision 7: a deleted environment (with all its folders) or deleted
   * folders lose their memberships, and their open invitations are revoked.
   */
  async removeResources(environmentId: string, folderIds: string[] | 'all'): Promise<{ members: number; invitations: number }> {
    if (folderIds !== 'all' && !folderIds.length) return { members: 0, invitations: 0 };
    if (databaseEnabled()) {
      const pool = getPool();
      const where =
        folderIds === 'all'
          ? `((resource_type = 'environment' AND resource_id = $1) OR (resource_type = 'folder' AND environment_id = $1::uuid))`
          : `(resource_type = 'folder' AND environment_id = $1::uuid AND resource_id = ANY($2::text[]))`;
      const args = folderIds === 'all' ? [environmentId] : [environmentId, folderIds];
      const m = await pool.query(`DELETE FROM resource_members WHERE ${where}`, args);
      const i = await pool.query(
        `UPDATE invitations SET revoked_at = NOW() WHERE accepted_at IS NULL AND revoked_at IS NULL AND ${where}`,
        args
      );
      return { members: m.rowCount ?? 0, invitations: i.rowCount ?? 0 };
    }
    const hit = (x: { resourceType: ShareResourceType; resourceId: string; environmentId: string | null }) =>
      folderIds === 'all'
        ? (x.resourceType === 'environment' && x.resourceId === environmentId) ||
          (x.resourceType === 'folder' && x.environmentId === environmentId)
        : x.resourceType === 'folder' && x.environmentId === environmentId && folderIds.includes(x.resourceId);
    const before = this.data.members.length;
    this.data.members = this.data.members.filter((m) => !hit(m));
    let invitations = 0;
    const now = new Date().toISOString();
    for (const inv of this.data.invitations) {
      if (isOpen(inv) && hit(inv)) {
        inv.revokedAt = now;
        invitations++;
      }
    }
    const members = before - this.data.members.length;
    if (members || invitations) await this.persist();
    return { members, invitations };
  }

  /**
   * SH-3: the highest role `principal` was given on this environment: on the
   * environment itself, on one of its folders, or on its workspace. Read
   * fresh each time (a removal on another instance applies at once).
   */
  async roleOnEnvironment(principal: string, environmentId: string, workspaceId: string | null): Promise<ShareRole | null> {
    let rows: Pick<ResourceMember, 'role'>[];
    if (databaseEnabled()) {
      const res = await getPool().query(
        `SELECT role FROM resource_members
          WHERE principal = $1
            AND ((resource_type = 'environment' AND resource_id = $2)
              OR (resource_type = 'folder' AND environment_id = $2::uuid)
              OR (resource_type = 'workspace' AND resource_id = $3))`,
        [principal, environmentId, workspaceId ?? '']
      );
      rows = res.rows as Pick<ResourceMember, 'role'>[];
    } else {
      rows = this.data.members.filter(
        (m) =>
          m.principal === principal &&
          ((m.resourceType === 'environment' && m.resourceId === environmentId) ||
            (m.resourceType === 'folder' && m.environmentId === environmentId) ||
            (m.resourceType === 'workspace' && workspaceId !== null && m.resourceId === workspaceId))
      );
    }
    return rows.reduce<ShareRole | null>((best, r) => higherShareRole(best, r.role), null);
  }
}
