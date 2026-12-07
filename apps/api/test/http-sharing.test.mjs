#!/usr/bin/env node
/**
 * SH-1 / SH-2 / SH-3: folder, environment and workspace sharing with email
 * invitations (server mode). Single-use hashed tokens, email binding, role
 * caps, idempotency, rate limit, audit, desktop 409, and the share-based role
 * on an environment's editing routes. No token is ever logged.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...extra });

/** A Studio session signed like the API signs them (admin key when no session secret). */
function session(sub, role, email) {
  const iat = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ sub, role, email, emailVerified: true, name: sub, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
  return ['mks', body, createHmac('sha256', ADMIN).update(body).digest('base64url')].join('.');
}
const tokenOf = (link) => decodeURIComponent(new URL(link).hash.replace(/^#token=/, ''));

describe('sharing and invitations (server mode, file storage)', () => {
  let api;
  let logs = '';
  let ws;
  let env;
  const editor = session(`ed-${randomUUID()}`, 'editor', 'ed@example.com');
  const viewer = session(`vi-${randomUUID()}`, 'viewer', 'vi@example.com');
  const anaSub = `ana-${randomUUID()}`;
  const ana = session(anaSub, 'viewer', 'ana@example.com');
  const folder = { resourceType: 'folder', resourceId: 'f-pay', environmentId: '' };

  const invite = (headers, body) =>
    json(`${api.base}/api/invitations`, { method: 'POST', headers, body: JSON.stringify({ ...folder, environmentId: env, ...body }) });
  const accept = (headers, token) => json(`${api.base}/api/invitations/accept`, { method: 'POST', headers, body: JSON.stringify({ token }) });
  const addRoute = (headers) =>
    json(`${api.base}/api/environments/${env}/routes`, {
      method: 'POST',
      headers: { ...headers, 'If-Match': '*' },
      body: JSON.stringify({ method: 'GET', path: `/p-${randomUUID().slice(0, 6)}` })
    });

  before(async () => {
    api = await startApi({ port: 4471, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_EMAIL_PROVIDER: 'log', MOCKORA_PUBLIC_URL: 'https://studio.example.com' } });
    api.child.stdout.on('data', (d) => (logs += d));
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    ws = list.body.workspaces[0].id;
    const created = await json(`${api.base}/api/environments`, { method: 'POST', headers: admin, body: JSON.stringify({ name: 'Orders', port: 4482, workspaceId: ws }) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    env = created.body.id;
    const put = await json(`${api.base}/api/environments/${env}`, {
      method: 'PUT',
      headers: { ...admin, 'If-Match': '*' },
      body: JSON.stringify({ folders: [{ id: 'f-pay', name: 'Pay', sortOrder: 0 }] })
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
  });
  after(async () => {
    await api?.stop();
  });

  it('auth status reports sharing and the signed-in user (never the session)', async () => {
    const st = await json(`${api.base}/api/auth/status`, { headers: as(editor) });
    assert.equal(st.body.sharingEnabled, true);
    assert.equal(st.body.user.email, 'ed@example.com');
    assert.doesNotMatch(JSON.stringify(st.body), /mks\./);
  });

  it('an editor invites: 201, pending, only a hash stored, link returned because no email went out', async () => {
    const r = await invite(as(editor), { emails: ['Ana@Example.com'], role: 'editor' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const [res] = r.body.invitations;
    assert.equal(res.created, true);
    assert.equal(res.invitation.email, 'ana@example.com');
    assert.equal(res.invitation.status, 'pending');
    assert.equal(res.invitation.role, 'editor');
    assert.equal(res.delivery.status, 'logged');
    assert.match(res.link, /^https:\/\/studio\.example\.com\/invite#token=/);
    assert.equal('tokenHash' in res.invitation, false);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    // idempotent per (resource, email) while pending: same invitation, no new link
    const again = await invite(as(editor), { emails: ['ana@example.com'], role: 'editor' });
    assert.equal(again.status, 200);
    assert.equal(again.body.invitations[0].created, false);
    assert.equal(again.body.invitations[0].invitation.id, res.invitation.id);
    assert.equal(again.body.invitations[0].link, undefined);
  });

  it('validation, viewers cannot invite, admin role cannot be granted, there are no unbound (link-only) invites', async () => {
    assert.equal((await invite(as(viewer), { emails: ['x@example.com'] })).status, 403);
    assert.equal((await invite(as(editor), { emails: ['x@example.com'], role: 'admin' })).status, 400);
    assert.equal((await invite(as(editor), { emails: ['not-an-email'] })).status, 400);
    assert.equal((await invite(as(editor), { emails: [] })).status, 400);
    assert.equal((await invite(as(editor), { emails: ['x@example.com'], resourceId: 'nope' })).status, 404);
    assert.equal((await invite(as(editor), { emails: ['x@example.com'], bindEmail: false })).status, 400);
  });

  it('accept needs a signed-in person with the invited email; single use; the share raises the role on that environment', async () => {
    const r = await invite(as(editor), { emails: ['ana2@example.com'], role: 'editor' });
    const token = tokenOf(r.body.invitations[0].link);
    // before: a viewer cannot add routes
    const anaB = session(`ana2-${randomUUID()}`, 'viewer', 'ana2@example.com');
    assert.equal((await addRoute(as(anaB))).status, 403);
    assert.equal((await accept(admin, token)).body.reason, 'sign_in_required');
    const wrong = await accept(as(viewer), token);
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.reason, 'email_mismatch');
    const ok = await accept(as(anaB), token);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.role, 'editor');
    assert.equal(ok.body.resource.path, `/w/${ws}/e/${env}/f/f-pay`);
    assert.equal((await accept(as(anaB), token)).body.already, true);
    // after: editing routes work, destructive ones still need the instance role
    assert.equal((await addRoute(as(anaB))).status, 201);
    assert.equal((await json(`${api.base}/api/environments/${env}`, { method: 'DELETE', headers: as(anaB) })).status, 403);
    assert.equal((await json(`${api.base}/api/environments/${env}/logs`, { method: 'DELETE', headers: as(anaB) })).status, 403);
    // members list shows them
    const shares = await json(`${api.base}/api/shares?resourceType=folder&resourceId=f-pay&environmentId=${env}`, { headers: as(editor) });
    assert.equal(shares.status, 200);
    assert.ok(shares.body.members.some((m) => m.email === 'ana2@example.com' && m.role === 'editor'));
    assert.equal(shares.body.linkAccess, 'members');
    // another person cannot reuse it
    const reuse = await accept(as(session(`z-${randomUUID()}`, 'viewer', 'ana2@example.com')), token);
    assert.equal(reuse.status, 409);
  });

  it('a bad token is 404; an issued key cannot manage invitations', async () => {
    const fake = ['mki', randomUUID().replace(/-/g, '')].join('_');
    assert.equal((await accept(as(ana), fake)).status, 404);
    const key = await json(`${api.base}/api/auth/keys`, { method: 'POST', headers: admin, body: JSON.stringify({ name: 'k', role: 'admin' }) });
    assert.equal(key.status, 201);
    const r = await invite(as(key.body.secret), { emails: ['x@example.com'] });
    assert.equal(r.status, 403);
    assert.equal(r.body.reason, 'legacy_key_not_allowed');
  });

  it('revoke: only the inviter or an admin; a revoked link is 410', async () => {
    const r = await invite(as(editor), { emails: ['rev@example.com'] });
    const { invitation, link } = r.body.invitations[0];
    const other = session(`ed2-${randomUUID()}`, 'editor', 'ed2@example.com');
    assert.equal((await json(`${api.base}/api/invitations/${invitation.id}`, { method: 'DELETE', headers: as(other) })).status, 403);
    assert.equal((await json(`${api.base}/api/invitations/${invitation.id}`, { method: 'DELETE', headers: as(editor) })).status, 204);
    assert.equal((await json(`${api.base}/api/invitations/${invitation.id}`, { method: 'DELETE', headers: as(editor) })).status, 409);
    const rev = await accept(as(session(`r-${randomUUID()}`, 'viewer', 'rev@example.com')), tokenOf(link));
    assert.equal(rev.status, 410);
    assert.equal(rev.body.reason, 'invitation_revoked');
  });

  it('resend issues a new link; the old one stops working', async () => {
    const r = await invite(as(editor), { emails: ['re@example.com'] });
    const { invitation, link } = r.body.invitations[0];
    const again = await json(`${api.base}/api/invitations/${invitation.id}/resend`, { method: 'POST', headers: as(editor) });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.notEqual(again.body.link, link);
    const who = session(`re-${randomUUID()}`, 'viewer', 're@example.com');
    assert.equal((await accept(as(who), tokenOf(link))).status, 404);
    assert.equal((await accept(as(who), tokenOf(again.body.link))).status, 200);
  });

  it('the inviter role caps the invite at accept time', async () => {
    const sub = `cap-${randomUUID()}`;
    const inviter = session(sub, 'editor', 'cap@example.com');
    const r = await invite(as(inviter), { emails: ['capped@example.com'], role: 'editor' });
    assert.equal(r.status, 201);
    // an admin lowers the inviter to viewer: they can no longer share
    const put = await json(`${api.base}/api/auth/principals/${encodeURIComponent(`session:${sub}`)}`, { method: 'PUT', headers: admin, body: JSON.stringify({ role: 'viewer' }) });
    assert.equal(put.status, 200);
    const res = await accept(as(session(`c-${randomUUID()}`, 'viewer', 'capped@example.com')), tokenOf(r.body.invitations[0].link));
    assert.equal(res.status, 403);
    assert.equal(res.body.reason, 'inviter_inactive');
  });

  it('manage access: an admin changes a role and removes a member, which removes the raised role', async () => {
    const sub = `m-${randomUUID()}`;
    const member = session(sub, 'viewer', 'member@example.com');
    const r = await invite(admin, { emails: ['member@example.com'], role: 'editor' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal((await accept(as(member), tokenOf(r.body.invitations[0].link))).status, 200);
    assert.equal((await addRoute(as(member))).status, 201);
    const target = { ...folder, environmentId: env, principal: `session:${sub}` };
    const viewerOnly = await json(`${api.base}/api/shares/members`, { method: 'PATCH', headers: as(viewer), body: JSON.stringify({ ...target, role: 'viewer' }) });
    assert.equal(viewerOnly.status, 403);
    const patch = await json(`${api.base}/api/shares/members`, { method: 'PATCH', headers: admin, body: JSON.stringify({ ...target, role: 'viewer' }) });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    assert.equal((await addRoute(as(member))).status, 403);
    const del = await json(`${api.base}/api/shares/members`, { method: 'DELETE', headers: admin, body: JSON.stringify(target) });
    assert.equal(del.status, 200);
    assert.ok(!del.body.members.some((m) => m.principal === `session:${sub}`));
  });

  it('every action is audited; settings show the email provider without a key; no token reached the logs', async () => {
    const a = await json(`${api.base}/api/audit?limit=500`, { headers: admin });
    const tools = new Set(a.body.entries.map((e) => e.tool));
    for (const t of ['sharing.invite.create', 'sharing.invite.exists', 'sharing.invite.accept', 'sharing.invite.revoke', 'sharing.invite.resend', 'sharing.member.role', 'sharing.member.remove']) {
      assert.ok(tools.has(t), t);
    }
    const st = await json(`${api.base}/api/settings/email`, { headers: admin });
    assert.equal(st.status, 200);
    assert.equal(st.body.provider, 'log');
    assert.equal(st.body.publicUrl, 'https://studio.example.com');
    assert.equal((await json(`${api.base}/api/settings/email`, { headers: as(editor) })).status, 403);
    assert.match(logs, /email\.logged/);
    assert.doesNotMatch(logs, /#token=mki_/);
    assert.doesNotMatch(logs, /mki_[A-Za-z0-9_-]{20,}/);
  });
});

describe('invitation rate limit (shared limiter)', () => {
  let api;
  before(async () => {
    api = await startApi({ port: 4472, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_INVITE_RATE_LIMIT: '2' } });
  });
  after(async () => {
    await api?.stop();
  });

  it('the third invitation in the window is 429 with Retry-After', async () => {
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    const ws = list.body.workspaces[0].id;
    const ed = session(`rl-${randomUUID()}`, 'editor', 'rl@example.com');
    const send = (email) => json(`${api.base}/api/invitations`, { method: 'POST', headers: as(ed), body: JSON.stringify({ resourceType: 'workspace', resourceId: ws, emails: [email] }) });
    assert.equal((await send('a@example.com')).status, 201);
    assert.equal((await send('b@example.com')).status, 201);
    const third = await send('c@example.com');
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
  });
});

describe('desktop mode: sharing is off', () => {
  let api;
  before(async () => {
    api = await startApi({ port: 4473, env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: undefined } });
  });
  after(async () => {
    await api?.stop();
  });

  it('409 sharing_requires_server_mode and sharingEnabled false', async () => {
    const st = await json(`${api.base}/api/auth/status`);
    assert.equal(st.body.sharingEnabled, false);
    const list = await json(`${api.base}/api/environments`);
    const r = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resourceType: 'workspace', resourceId: list.body.workspaces[0].id, emails: ['a@example.com'] })
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'sharing_requires_server_mode');
    assert.match(r.body.error, /Desktop is single-user, so invitations aren't available/);
    assert.equal(st.body.desktopMode, true);
  });
});
