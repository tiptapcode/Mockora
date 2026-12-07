import { createHash, randomBytes } from 'node:crypto';
import type { Express, Response } from 'express';
import {
  INVITE_MAX_EMAILS,
  normalizeEmail,
  SHARE_RESOURCE_TYPES,
  type AuthRole,
  type EnvironmentDefinition,
  type InviteResult,
  type ShareResourceType,
  type ShareRole,
  type Workspace
} from '@mockora/shared';
import type { ApiKeyStore } from '../auth/api-keys.js';
import { roleAtLeast } from '../auth/api-keys.js';
import type { AuditLog } from '../auth/audit.js';
import { principalOf, type AuthedRequest } from '../auth/middleware.js';
import { policy } from '../auth/route-policy.js';
import { hiddenFromShareOnly, keyAllowsEnvironment, keyAllowsWorkspace } from '../auth/scope.js';
import type { TokenWriteLimiter } from '../auth/token-guard.js';
import { inviteTtlHours, publicUrl } from '../config.js';
import { emailStatus, type EmailProvider } from '../email/mailer.js';
import { inviteEmail } from '../email/templates.js';
import { isDesktopMode } from '../db/pool.js';
import { param } from '../http-params.js';
import { asyncHandler } from '../middleware.js';
import { log } from '../ops/logger.js';
import { publicInvitation, type InvitationRow, type ResourceKey, type SharingStore } from './store.js';

/** The raw invite token: 32 random bytes; only its SHA-256 is stored. */
export function newInviteToken(): string {
  return ['mki', randomBytes(32).toString('base64url')].join('_');
}

export function hashInviteToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** The accept link. The token rides in the fragment, so it never reaches a server log. */
export function inviteLink(raw: string, base = publicUrl()): string {
  return `${base}/invite#token=${encodeURIComponent(raw)}`;
}

export type SharingDeps = {
  sharing: SharingStore;
  keys: ApiKeyStore;
  audit: AuditLog;
  limiter: TokenWriteLimiter;
  mailer: () => EmailProvider;
  getEnv: (id: string) => EnvironmentDefinition | null;
  listWorkspaces: () => Workspace[];
  /** The caller's instance role (anonymous is admin only when nothing enforces auth). */
  callerRole: (req: AuthedRequest) => AuthRole | null;
  /** Server mode with auth enforced (like personal tokens). */
  enabled: () => boolean;
};

type Resolved = ResourceKey & {
  environmentId: string | null;
  workspaceId: string | null;
  organizationId: string | null;
  label: string;
  /** Studio path of the resource (for the accept redirect and Copy link). */
  path: string;
};

const SHARE_RANK: Record<ShareRole, number> = { viewer: 1, editor: 2 };

/** H1: the inviter's role caps the grant. No known role means no grant (fail closed). */
export function capRole(role: ShareRole, cap: AuthRole | null): ShareRole | null {
  if (!cap) return null;
  if (cap === 'admin') return role;
  return SHARE_RANK[cap as ShareRole] < SHARE_RANK[role] ? (cap as ShareRole) : role;
}

const isShareRole = (v: unknown): v is ShareRole => v === 'viewer' || v === 'editor';
const isResourceType = (v: unknown): v is ShareResourceType => SHARE_RESOURCE_TYPES.includes(v as ShareResourceType);

/** DE-1: 400 validation_failed naming the field (the message's first word unless given). */
function bad(res: Response, error: string, field: string = error.split(' ')[0]!) {
  res.status(400).json({ error, reason: 'validation_failed', field });
}

export function mountSharingRoutes(app: Express, deps: SharingDeps) {
  const { sharing, keys, audit } = deps;

  function serverModeOnly(res: Response): boolean {
    if (deps.enabled()) return true;
    res.status(409).json({
      error: isDesktopMode()
        ? "Desktop is single-user, so invitations aren't available."
        : 'Invitations need sign-in. Set MOCKORA_AUTH_REQUIRED=true or configure OIDC SSO (MOCKORA_OIDC_*); invitees accept with a verified email.',
      reason: 'sharing_requires_server_mode'
    });
    return false;
  }

  /** The name of what a row shares, so lists never show a bare id; undefined when it no longer exists. */
  function resourceLabelOf(row: { resourceType: ShareResourceType; resourceId: string; environmentId: string | null }): string | undefined {
    if (row.resourceType === 'workspace') return deps.listWorkspaces().find((w) => w.id === row.resourceId)?.name;
    if (row.resourceType === 'environment') return deps.getEnv(row.resourceId)?.name;
    const env = row.environmentId ? deps.getEnv(row.environmentId) : null;
    const folder = env?.folders?.find((f) => f.id === row.resourceId);
    return folder && env ? `${folder.name} in ${env.name}` : folder?.name;
  }

  /** Workspace, environment or folder from a request; 400 / 404 / 403 answered here. */
  function resolve(
    req: AuthedRequest,
    res: Response,
    src: Record<string, unknown>,
    // an invite token is its own proof of access, so accepting is not limited by the caller's other shares
    opts: { viaInviteToken?: boolean } = {}
  ): Resolved | null {
    // F1: a resource a share-only session cannot see answers like one that does not exist
    const hidden = (kind: 'workspace' | 'environment', id: string) =>
      !opts.viaInviteToken && hiddenFromShareOnly(req, kind, id, { getEnv: deps.getEnv, workspaces: deps.listWorkspaces });
    const type = src.resourceType;
    const id = typeof src.resourceId === 'string' ? src.resourceId.trim() : '';
    if (!isResourceType(type) || !id || id.length > 200) {
      bad(res, 'resourceType must be workspace, environment or folder, with a resourceId');
      return null;
    }
    const workspaces = deps.listWorkspaces();
    if (type === 'workspace') {
      const ws = workspaces.find((w) => w.id === id);
      if (!ws || hidden('workspace', ws.id)) {
        res.status(404).json({ error: 'Workspace not found', reason: 'not_found' });
        return null;
      }
      if (!keyAllowsWorkspace(req, ws)) {
        res.status(403).json({ error: 'Forbidden', reason: 'forbidden' });
        return null;
      }
      return { resourceType: type, resourceId: id, environmentId: null, workspaceId: ws.id, organizationId: ws.organizationId ?? null, label: ws.name, path: `/w/${encodeURIComponent(ws.id)}` };
    }
    const envId = type === 'environment' ? id : typeof src.environmentId === 'string' ? src.environmentId : '';
    if (!envId) {
      bad(res, 'environmentId is required for a folder');
      return null;
    }
    const env = deps.getEnv(envId);
    if (!env || hidden('environment', env.id)) {
      res.status(404).json({ error: 'Environment not found', reason: 'not_found' });
      return null;
    }
    if (!keyAllowsEnvironment(req, env, workspaces)) {
      res.status(403).json({ error: 'Forbidden', reason: 'forbidden' });
      return null;
    }
    const ws = workspaces.find((w) => w.id === env.workspaceId) ?? null;
    const base = `/w/${encodeURIComponent(env.workspaceId ?? '')}/e/${encodeURIComponent(env.id)}`;
    const common = { environmentId: env.id, workspaceId: env.workspaceId ?? null, organizationId: ws?.organizationId ?? null };
    if (type === 'environment') {
      return { resourceType: type, resourceId: id, ...common, label: env.name, path: base };
    }
    const folder = (env.folders ?? []).find((f) => f.id === id);
    if (!folder) {
      res.status(404).json({ error: 'Folder not found', reason: 'not_found' });
      return null;
    }
    return { resourceType: type, resourceId: id, ...common, label: `${env.name} / ${folder.name}`, path: `${base}/f/${encodeURIComponent(folder.id)}` };
  }

  /**
   * The caller's role on a resource: their instance role, raised by a
   * membership on it (or on its environment or workspace) unless an admin
   * set their role explicitly. Never above editor from a membership.
   */
  async function roleOn(req: AuthedRequest, r: Resolved): Promise<AuthRole | null> {
    const base = deps.callerRole(req);
    if (!req.session) return base;
    const principal = principalOf(req);
    const state = await keys.principalState(principal, true);
    // fail closed: a membership never counts without recorded principal state
    if (!state || state.adminSet || state.disabled) return base;
    let member: ShareRole | null = null;
    if (r.environmentId) member = await sharing.roleOnEnvironment(principal, r.environmentId, r.workspaceId);
    else if (r.workspaceId) member = (await sharing.member({ resourceType: 'workspace', resourceId: r.workspaceId }, principal))?.role ?? null;
    if (!base) return member;
    if (!member || roleAtLeast(base, member)) return base;
    return member;
  }

  function record(req: AuthedRequest, tool: string, status: number, environmentId: string | null) {
    void audit.record({
      tokenId: null,
      tokenName: null,
      actor: principalOf(req),
      tool,
      method: req.method,
      path: req.path,
      environmentId,
      status,
      result: status < 400 ? 'ok' : status === 403 || status === 429 ? 'denied' : 'error'
    });
  }

  /** L4: the whole batch is taken or none of it is. */
  async function limited(req: AuthedRequest, res: Response, n: number): Promise<boolean> {
    const wait = await deps.limiter.take(`invite:${principalOf(req)}`, n);
    if (!wait) return false;
    res.setHeader('Retry-After', String(wait));
    res.status(429).json({ error: 'Too many invitations; try again later', reason: 'rate_limited', retryAfter: wait });
    return true;
  }

  function inviterName(req: AuthedRequest): string {
    return req.session?.name || req.session?.email || (req.apiKey ? 'A Mockora admin' : 'A teammate');
  }

  async function deliver(row: InvitationRow, raw: string, label: string): Promise<Pick<InviteResult, 'delivery' | 'link'>> {
    const link = inviteLink(raw);
    const mail = inviteEmail({ to: row.email, inviterName: row.inviterName ?? '', resourceLabel: label, role: row.role, link, expiresAt: row.expiresAt });
    let delivery: InviteResult['delivery'];
    try {
      const out = await deps.mailer().send({ ...mail, to: row.email, kind: 'invitation', secrets: [raw, link, encodeURIComponent(raw)] });
      delivery = out.status === 'failed' ? { status: 'failed', provider: out.provider, error: out.error } : { status: out.status, provider: out.provider };
    } catch {
      delivery = { status: 'failed', provider: 'unknown', error: 'Email could not be sent' };
    }
    if (delivery.status === 'sent') await sharing.noteSent(row.id);
    // the link goes back to the inviter only when nobody was emailed
    return delivery.status === 'sent' ? { delivery } : { delivery, link };
  }

  function canManageInvite(req: AuthedRequest, row: InvitationRow): boolean {
    return deps.callerRole(req) === 'admin' || row.invitedBy === principalOf(req);
  }

  const managePolicy = policy({ role: 'viewer', sessionOnly: true });

  // ---- invitations ----
  app.post(
    '/api/invitations',
    managePolicy,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!serverModeOnly(res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const r = resolve(req, res, body);
      if (!r) return;
      const role = body.role ?? 'viewer';
      if (!isShareRole(role)) return bad(res, 'role must be viewer or editor');
      const rawEmails = Array.isArray(body.emails) ? body.emails : body.email !== undefined ? [body.email] : [];
      if (!rawEmails.length || rawEmails.length > INVITE_MAX_EMAILS) {
        return bad(res, `emails must list 1 to ${INVITE_MAX_EMAILS} addresses`);
      }
      const emails: string[] = [];
      for (const e of rawEmails) {
        const n = normalizeEmail(e);
        if (!n) return bad(res, 'every email must be a valid address', 'emails');
        if (!emails.includes(n)) emails.push(n);
      }
      // decision 3: every invitation is bound to its email; there are no link-only invites
      if (body.bindEmail !== undefined) return bad(res, 'bindEmail is not supported: every invitation is bound to its email');
      // M2: only instance editors and admins invite, capped at their instance role
      const mine = deps.callerRole(req);
      if (!mine || !roleAtLeast(mine, 'editor')) {
        record(req, 'sharing.invite.create', 403, r.environmentId);
        const viaShare = await roleOn(req, r);
        if (viaShare && roleAtLeast(viaShare, 'editor')) {
          res.status(403).json({
            error: 'Access given by a share cannot be passed on. Ask an editor or admin of this workspace to invite them.',
            reason: 'share_cannot_invite'
          });
          return;
        }
        res.status(403).json({ error: 'Editors and admins can invite people', reason: 'forbidden', needed: 'editor' });
        return;
      }
      if (!roleAtLeast(mine, role)) {
        record(req, 'sharing.invite.create', 403, r.environmentId);
        res.status(403).json({ error: `Your role (${mine}) cannot grant ${role}`, reason: 'role_exceeds_inviter' });
        return;
      }
      if (await limited(req, res, emails.length)) {
        record(req, 'sharing.invite.create', 429, r.environmentId);
        return;
      }
      const expiresAt = new Date(Date.now() + inviteTtlHours() * 3_600_000).toISOString();
      const results: InviteResult[] = [];
      for (const email of emails) {
        const raw = newInviteToken();
        const { row, created } = await sharing.createOrGet({
          organizationId: r.organizationId,
          workspaceId: r.workspaceId,
          resourceType: r.resourceType,
          resourceId: r.resourceId,
          environmentId: r.environmentId,
          email,
          role,
          invitedBy: principalOf(req),
          inviterName: inviterName(req).slice(0, 120),
          tokenHash: hashInviteToken(raw),
          expiresAt
        });
        // idempotent: an open invitation is returned as is (resend issues a new link)
        const sent = created ? await deliver(row, raw, r.label) : { delivery: null };
        results.push({ invitation: publicInvitation(row), created, ...sent });
        record(req, created ? 'sharing.invite.create' : 'sharing.invite.exists', created ? 201 : 200, r.environmentId);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(results.some((x) => x.created) ? 201 : 200).json({ invitations: results });
    })
  );

  app.get(
    '/api/invitations',
    managePolicy,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!serverModeOnly(res)) return;
      const q = req.query as Record<string, unknown>;
      res.setHeader('Cache-Control', 'no-store');
      if (q.resourceType === undefined && q.resourceId === undefined) {
        // Settings → Members & invites: every invitation (admins)
        if (deps.callerRole(req) !== 'admin') {
          res.status(403).json({ error: 'Forbidden', reason: 'forbidden', needed: 'admin' });
          return;
        }
        // U10: members (with roles) as well as invitations
        const named = <T extends { resourceType: ShareResourceType; resourceId: string; environmentId: string | null }>(row: T): T & { resourceLabel?: string } => {
          const label = resourceLabelOf(row);
          return label ? { ...row, resourceLabel: label } : row;
        };
        res.json({
          invitations: (await sharing.list()).map((i) => named(publicInvitation(i))),
          members: (await sharing.allMembers()).map(named)
        });
        return;
      }
      const r = resolve(req, res, q);
      if (!r) return;
      const mine = await roleOn(req, r);
      if (!mine || !roleAtLeast(mine, 'editor')) {
        res.status(403).json({ error: 'Forbidden', reason: 'forbidden', needed: 'editor' });
        return;
      }
      res.json({ invitations: (await sharing.list(r)).map((i) => publicInvitation(i)) });
    })
  );

  app.delete(
    '/api/invitations/:id',
    managePolicy,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!serverModeOnly(res)) return;
      const row = await sharing.get(param(req.params.id, 'id'));
      if (!row) {
        res.status(404).json({ error: 'Invitation not found', reason: 'not_found' });
        return;
      }
      if (!canManageInvite(req, row)) {
        record(req, 'sharing.invite.revoke', 403, row.environmentId);
        res.status(403).json({ error: 'Only the person who sent it or an admin can revoke this invitation', reason: 'forbidden' });
        return;
      }
      if (!(await sharing.revoke(row.id))) {
        res.status(409).json({ error: 'This invitation is no longer open', reason: 'invitation_closed', status: publicInvitation(row).status });
        return;
      }
      record(req, 'sharing.invite.revoke', 204, row.environmentId);
      res.status(204).end();
    })
  );

  app.post(
    '/api/invitations/:id/resend',
    managePolicy,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!serverModeOnly(res)) return;
      const row = await sharing.get(param(req.params.id, 'id'));
      if (!row) {
        res.status(404).json({ error: 'Invitation not found', reason: 'not_found' });
        return;
      }
      if (!canManageInvite(req, row)) {
        record(req, 'sharing.invite.resend', 403, row.environmentId);
        res.status(403).json({ error: 'Only the person who sent it or an admin can resend this invitation', reason: 'forbidden' });
        return;
      }
      if (row.acceptedAt || row.revokedAt) {
        res.status(409).json({ error: 'This invitation is no longer open', reason: 'invitation_closed', status: publicInvitation(row).status });
        return;
      }
      const r = resolve(req, res, { resourceType: row.resourceType, resourceId: row.resourceId, environmentId: row.environmentId });
      if (!r) return;
      if (await limited(req, res, 1)) {
        record(req, 'sharing.invite.resend', 429, row.environmentId);
        return;
      }
      const raw = newInviteToken();
      const rotated = await sharing.rotate(row.id, hashInviteToken(raw), new Date(Date.now() + inviteTtlHours() * 3_600_000).toISOString());
      if (!rotated) {
        res.status(409).json({ error: 'This invitation is no longer open', reason: 'invitation_closed' });
        return;
      }
      const sent = await deliver(rotated, raw, r.label);
      record(req, 'sharing.invite.resend', 200, row.environmentId);
      // L7: report the count after this send
      const fresh = (await sharing.get(rotated.id)) ?? rotated;
      res.setHeader('Cache-Control', 'no-store');
      res.json({ invitation: publicInvitation(fresh), created: false, ...sent } satisfies InviteResult);
    })
  );

  app.post(
    '/api/invitations/accept',
    policy({ tokens: false }),
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!serverModeOnly(res)) return;
      if (!req.session) {
        res.status(401).json({ error: 'Sign in to accept this invitation', reason: 'sign_in_required' });
        return;
      }
      const token = (req.body ?? {}).token;
      if (typeof token !== 'string' || token.length < 20 || token.length > 200) {
        return bad(res, 'token is required');
      }
      const principal = principalOf(req);
      const row = await sharing.findByHash(hashInviteToken(token));
      const fail = (status: number, reason: string, error: string) => {
        record(req, 'sharing.invite.accept', status, row?.environmentId ?? null);
        res.status(status).json({ error, reason });
      };
      if (!row) return fail(404, 'invitation_invalid', 'This invitation link is not valid');
      const status = publicInvitation(row).status;
      if (status === 'accepted') {
        if (row.acceptedBy === principal) {
          const r = resolve(req, res, { resourceType: row.resourceType, resourceId: row.resourceId, environmentId: row.environmentId }, { viaInviteToken: true });
          if (!r) return;
          res.json({ accepted: true, already: true, role: row.role, resource: { type: r.resourceType, id: r.resourceId, environmentId: r.environmentId, workspaceId: r.workspaceId, label: r.label, path: r.path } });
          return;
        }
        return fail(409, 'invitation_used', 'This invitation has already been used');
      }
      if (status === 'revoked') return fail(410, 'invitation_revoked', 'This invitation was revoked');
      if (status === 'expired') return fail(410, 'invitation_expired', 'This invitation has expired; ask for a new one');
      const email = normalizeEmail(req.session.email);
      if (!email || email !== row.email) {
        return fail(403, 'email_mismatch', 'This invitation was sent to a different email address. Sign in with that address.');
      }
      // M1: the identity provider must vouch for the address
      if (req.session.emailVerified !== true) {
        return fail(403, 'email_unverified', 'Your sign-in did not confirm this email address is verified. Verify it with your identity provider, then sign in again.');
      }
      // the inviter must still be active, and can never grant more than they now have (fail closed)
      const inviter = await keys.principalState(row.invitedBy, true);
      if (inviter?.disabled) return fail(403, 'inviter_inactive', 'The person who invited you no longer has access');
      let inviterRole: AuthRole | null = inviter?.role ?? null;
      if (row.invitedBy.startsWith('key:')) {
        const key = await keys.get(row.invitedBy.slice(4));
        if (!key) return fail(403, 'inviter_inactive', 'The person who invited you no longer has access');
        inviterRole = key.role;
      } else if (!inviter) {
        return fail(403, 'inviter_inactive', 'The person who invited you no longer has access');
      }
      if (!inviterRole || !roleAtLeast(inviterRole, 'editor')) {
        return fail(403, 'inviter_inactive', 'The person who invited you can no longer share this');
      }
      const role = capRole(row.role, inviterRole);
      if (!role) return fail(403, 'inviter_inactive', 'The person who invited you can no longer share this');
      const r = resolve(req, res, { resourceType: row.resourceType, resourceId: row.resourceId, environmentId: row.environmentId }, { viaInviteToken: true });
      if (!r) {
        record(req, 'sharing.invite.accept', res.statusCode, row.environmentId);
        return;
      }
      const accepted = await sharing.accept(row.id, principal, {
        resourceType: r.resourceType,
        resourceId: r.resourceId,
        email,
        environmentId: r.environmentId,
        workspaceId: r.workspaceId,
        organizationId: r.organizationId,
        role,
        addedBy: row.invitedBy
      });
      if (!accepted) return fail(409, 'invitation_used', 'This invitation has already been used');
      record(req, 'sharing.invite.accept', 200, r.environmentId);
      log.info('sharing.invite_accepted', { invitationId: row.id, resourceType: r.resourceType });
      // L6: an admin-set role is authoritative, so the share may not change what they can do
      const mineState = await keys.principalState(principal, true);
      const base = deps.callerRole(req);
      const effectiveRole: AuthRole | null =
        mineState?.adminSet || mineState?.disabled ? base : base && roleAtLeast(base, role) ? base : role;
      res.json({
        accepted: true,
        role,
        effectiveRole,
        resource: { type: r.resourceType, id: r.resourceId, environmentId: r.environmentId, workspaceId: r.workspaceId, label: r.label, path: r.path }
      });
    })
  );

  // ---- members (Manage access) ----
  app.get(
    '/api/shares',
    managePolicy,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!serverModeOnly(res)) return;
      const r = resolve(req, res, req.query as Record<string, unknown>);
      if (!r) return;
      const mine = await roleOn(req, r);
      if (!mine) {
        res.status(403).json({ error: 'Forbidden', reason: 'forbidden' });
        return;
      }
      const canInvite = roleAtLeast(mine, 'editor');
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        resource: { type: r.resourceType, id: r.resourceId, environmentId: r.environmentId, workspaceId: r.workspaceId, label: r.label, path: r.path },
        role: mine,
        canInvite,
        canManage: mine === 'admin',
        members: await sharing.members(r),
        invitations: canInvite ? (await sharing.list(r)).map((i) => publicInvitation(i)).filter((i) => i.status === 'pending') : [],
        // link access: a Studio link opens only for people who can already sign in here
        linkAccess: 'members'
      });
    })
  );

  async function memberChange(req: AuthedRequest, res: Response, tool: string, apply: (r: Resolved, principal: string) => Promise<boolean>) {
    if (!serverModeOnly(res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const r = resolve(req, res, body);
    if (!r) return;
    const principal = typeof body.principal === 'string' ? body.principal : '';
    if (!principal) return bad(res, 'principal is required');
    const member = await sharing.member(r, principal);
    if (!member) {
      res.status(404).json({ error: 'Member not found', reason: 'not_found' });
      return;
    }
    const mine = await roleOn(req, r);
    if (!(mine === 'admin' || (member.addedBy === principalOf(req) && mine && roleAtLeast(mine, 'editor')))) {
      record(req, tool, 403, r.environmentId);
      res.status(403).json({ error: 'Only admins or the person who invited them can change this access', reason: 'forbidden' });
      return;
    }
    if (body.role !== undefined && mine && !roleAtLeast(mine, body.role as ShareRole)) {
      res.status(403).json({ error: `Your role (${mine}) cannot grant ${String(body.role)}`, reason: 'role_exceeds_inviter' });
      return;
    }
    const ok = await apply(r, principal);
    record(req, tool, ok ? 200 : 404, r.environmentId);
    if (!ok) {
      res.status(404).json({ error: 'Member not found', reason: 'not_found' });
      return;
    }
    res.json({ members: await sharing.members(r) });
  }

  app.patch(
    '/api/shares/members',
    managePolicy,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!serverModeOnly(res)) return;
      const role = (req.body ?? {}).role;
      if (!isShareRole(role)) return bad(res, 'role must be viewer or editor');
      await memberChange(req, res, 'sharing.member.role', (r, principal) => sharing.setMemberRole(r, principal, role));
    })
  );

  app.delete(
    '/api/shares/members',
    managePolicy,
    asyncHandler(async (req: AuthedRequest, res) => {
      await memberChange(req, res, 'sharing.member.remove', (r, principal) => sharing.removeMember(r, principal));
    })
  );

  // ---- Settings → Email delivery (read only, never a key) ----
  app.get(
    '/api/settings/email',
    policy({ role: 'admin', sessionOnly: true }),
    asyncHandler(async (req: AuthedRequest, res) => {
      if (deps.callerRole(req) !== 'admin') {
        res.status(403).json({ error: 'Forbidden', reason: 'forbidden', needed: 'admin' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ...emailStatus(), publicUrl: publicUrl(), inviteTtlHours: inviteTtlHours(), sharingEnabled: deps.enabled() });
    })
  );
}
