#!/usr/bin/env node
/**
 * PR #13 QA fixes for sharing:
 * - B1: shares raise only an explicit allowlist of routes (never traffic,
 *   env token, key, admin, destructive or wholesale-replace routes).
 * - M2: share-only editors cannot invite (403 share_cannot_invite).
 * - Decision 3: no link-only invitations.
 * - M1: NFKC look-alikes are rejected; email_verified is required.
 * - Decision 7: deleting a folder or environment drops its shares.
 * - H1: file-backed server mode keeps disables across a restart.
 * - L4 / L5: refused batches spend no rate limit; desktop PATCH is 409.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...extra });

function session(sub, role, email, { verified = true } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { sub, role, email, name: sub, provider: 'oidc', iat, exp: iat + 3600 };
  if (verified) claims.emailVerified = true;
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return ['mks', body, createHmac('sha256', ADMIN).update(body).digest('base64url')].join('.');
}
const tokenOf = (link) => decodeURIComponent(new URL(link).hash.replace(/^#token=/, ''));

/** The routes a share may raise (method + path). Everything else: never. */
const SHARE_ALLOWLIST = [
  'PUT /api/environments/:id',
  'POST /api/environments/:id/routes',
  'PUT /api/environments/:id/routes/:routeId',
  'POST /api/environments/:id/start',
  'POST /api/environments/:id/stop',
  'POST /api/environments/:id/logs/:logId/mock',
  'POST /api/environments/:id/import/openapi'
].sort();

async function setupEnv(api, name, port, folders) {
  const list = await json(`${api.base}/api/environments`, { headers: admin });
  const ws = list.body.workspaces[0].id;
  const created = await json(`${api.base}/api/environments`, { method: 'POST', headers: admin, body: JSON.stringify({ name, port, workspaceId: ws }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const put = await json(`${api.base}/api/environments/${created.body.id}`, {
    method: 'PUT',
    headers: { ...admin, 'If-Match': '*' },
    body: JSON.stringify({ folders: folders.map((id, i) => ({ id, name: id, sortOrder: i })) })
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  return { ws, env: created.body.id };
}

async function share(api, env, folderId, email, sess, role = 'editor') {
  const r = await json(`${api.base}/api/invitations`, {
    method: 'POST',
    headers: admin,
    body: JSON.stringify({ resourceType: 'folder', resourceId: folderId, environmentId: env, emails: [email], role })
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await json(`${api.base}/api/invitations/accept`, { method: 'POST', headers: as(sess), body: JSON.stringify({ token: tokenOf(r.body.invitations[0].link) }) });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return r.body.invitations[0].invitation;
}

describe('share scope, invites and cleanup (server mode, file storage)', () => {
  let api;
  let env;
  const manifestDir = mkdtempSync(path.join(tmpdir(), 'mockora-manifest-'));
  const manifestFile = path.join(manifestDir, 'routes.json');
  const viSub = `vi-${randomUUID()}`;
  const vi = session(viSub, 'viewer', 'vi@example.com');

  before(async () => {
    api = await startApi({
      port: 4501,
      env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_EMAIL_PROVIDER: 'log', MOCKORA_PUBLIC_URL: 'https://studio.example.com', MOCKORA_ROUTE_MANIFEST: manifestFile }
    });
    ({ env } = await setupEnv(api, 'Scope', 4511, ['f1', 'f2']));
    await share(api, env, 'f1', 'vi@example.com', vi);
  });
  after(async () => {
    await api?.stop();
    rmSync(manifestDir, { recursive: true, force: true });
  });

  it('B1: the manifest marks exactly the allowlist as share-raisable', () => {
    const rows = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const raisable = rows.filter((r) => r.policy?.shareRaisable).map((r) => `${r.method.toUpperCase()} ${r.path}`).sort();
    assert.deepEqual(raisable, SHARE_ALLOWLIST);
    for (const r of rows.filter((x) => x.policy?.shareRaisable)) {
      assert.ok(!r.policy.scopes.includes('traffic') && !r.policy.scopes.includes('destructive'), `${r.method} ${r.path}`);
      assert.notEqual(r.policy.role, 'admin');
      assert.equal(r.policy.sessionOnly, false);
    }
  });

  it('B1: a viewer with an editor share is raised on allowlisted routes only, for every /api route', async () => {
    const rows = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const route = await json(`${api.base}/api/environments/${env}/routes`, {
      method: 'POST',
      headers: { ...admin, 'If-Match': '*' },
      body: JSON.stringify({ method: 'GET', path: '/scope-r' })
    });
    assert.equal(route.status, 201, JSON.stringify(route.body));
    const routeId = route.body.route?.id ?? route.body.id ?? route.body.routes?.at(-1)?.id;
    assert.ok(routeId, JSON.stringify(route.body).slice(0, 300));
    const bodies = {
      'PUT /api/environments/:id': { name: 'Scope renamed' },
      'POST /api/environments/:id/routes': { method: 'GET', path: `/scope-${randomUUID().slice(0, 6)}` },
      'PUT /api/environments/:id/routes/:routeId': { id: routeId, method: 'GET', path: '/scope-r2' },
      'POST /api/environments/:id/import/openapi': { spec: 'openapi: 3.0.0\ninfo: {title: t, version: "1"}\npaths: {}\n' }
    };
    const results = [];
    for (const r of rows) {
      const key = `${r.method.toUpperCase()} ${r.path}`;
      if (!r.path.startsWith('/api/environments/:id')) {
        // not an environment route: a share can never apply
        assert.equal(Boolean(r.policy?.shareRaisable), false, key);
        continue;
      }
      // viewers already reach viewer routes; only routes above viewer need a raise
      if (!r.policy?.role || r.policy.role === 'viewer') continue;
      const url = `${api.base}${r.path.replace(':id', env).replace(':routeId', routeId).replace(':logId', 'nope')}`;
      const method = r.method.toUpperCase();
      const res = await json(url, {
        method,
        headers: { ...as(vi), 'If-Match': '*' },
        body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(bodies[key] ?? (r.path.endsWith('/data') || r.path.endsWith('/callbacks') ? [] : {}))
      });
      results.push([key, res.status]);
      if (SHARE_ALLOWLIST.includes(key)) assert.ok(res.status !== 403 && res.status !== 401, `${key} should be raised, got ${res.status} ${JSON.stringify(res.body)}`);
      else assert.equal(res.status, 403, `${key} must not be raised (got ${res.status})`);
    }
    // the ones QA called out
    const keys = results.map(([k]) => k);
    for (const k of ['POST /api/environments/:id/token/rotate', 'PUT /api/environments/:id/data', 'PUT /api/environments/:id/callbacks']) {
      assert.ok(keys.includes(k), k);
    }
    await json(`${api.base}/api/environments/${env}/stop`, { method: 'POST', headers: admin });
  });

  it('B1: env PUT through a share cannot replace data or callbacks wholesale', async () => {
    for (const body of [{ data: [] }, { callbacks: [] }, { tls: { enabled: true } }]) {
      const r = await json(`${api.base}/api/environments/${env}`, { method: 'PUT', headers: { ...as(vi), 'If-Match': '*' }, body: JSON.stringify(body) });
      assert.equal(r.status, 403, JSON.stringify(body));
    }
  });

  it('an unchanged tls value is accepted from a share editor (like proxy, host and port); a changed one is not', async () => {
    const cur = await json(`${api.base}/api/environments/${env}`, { headers: admin });
    assert.equal(cur.status, 200);
    const put = (body) => json(`${api.base}/api/environments/${env}`, { method: 'PUT', headers: { ...as(vi), 'If-Match': '*' }, body: JSON.stringify(body) });
    const ok = await put({ name: cur.body.name, tls: cur.body.tls, proxy: cur.body.proxy, hostname: cur.body.hostname, port: cur.body.port });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await put({ tls: { ...(cur.body.tls ?? {}), enabled: !cur.body.tls?.enabled } })).status, 403);
    assert.equal((await put({ tls: true })).status, 403);
  });

  it('M2: a share-only editor cannot invite (403 at create, never an unusable 201)', async () => {
    const r = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: as(vi),
      body: JSON.stringify({ resourceType: 'folder', resourceId: 'f1', environmentId: env, emails: ['friend@example.com'], role: 'viewer' })
    });
    assert.equal(r.status, 403);
    assert.equal(r.body.reason, 'share_cannot_invite');
  });

  it('decision 3: link-only (bindEmail:false) invitations do not exist', async () => {
    const r = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ resourceType: 'folder', resourceId: 'f1', environmentId: env, emails: ['x@example.com'], bindEmail: false })
    });
    assert.equal(r.status, 400);
  });

  it('M1: look-alike addresses are refused and email_verified is required', async () => {
    const kelvin = '\u212Aate@qa.test';
    const bad = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ resourceType: 'folder', resourceId: 'f1', environmentId: env, emails: [kelvin] })
    });
    assert.equal(bad.status, 400);
    const r = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ resourceType: 'folder', resourceId: 'f1', environmentId: env, emails: ['Kate@QA.test'] })
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.invitations[0].invitation.email, 'kate@qa.test');
    const token = tokenOf(r.body.invitations[0].link);
    const accept = (s) => json(`${api.base}/api/invitations/accept`, { method: 'POST', headers: as(s), body: JSON.stringify({ token }) });
    const look = await accept(session(`k1-${randomUUID()}`, 'viewer', kelvin));
    assert.equal(look.status, 403);
    assert.equal(look.body.reason, 'email_mismatch');
    const unverified = await accept(session(`k2-${randomUUID()}`, 'viewer', 'kate@qa.test', { verified: false }));
    assert.equal(unverified.status, 403);
    assert.equal(unverified.body.reason, 'email_unverified');
    const ok = await accept(session(`k3-${randomUUID()}`, 'viewer', 'KATE@qa.test'));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('L6: accept reports the effective role (an admin-set role is not raised)', async () => {
    const sub = `as-${randomUUID()}`;
    const s = session(sub, 'viewer', 'adminset@example.com');
    await json(`${api.base}/api/auth/status`, { headers: as(s) });
    const put = await json(`${api.base}/api/auth/principals/${encodeURIComponent(`session:${sub}`)}`, { method: 'PUT', headers: admin, body: JSON.stringify({ role: 'viewer' }) });
    assert.equal(put.status, 200);
    const r = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ resourceType: 'folder', resourceId: 'f1', environmentId: env, emails: ['adminset@example.com'], role: 'editor' })
    });
    const a = await json(`${api.base}/api/invitations/accept`, { method: 'POST', headers: as(s), body: JSON.stringify({ token: tokenOf(r.body.invitations[0].link) }) });
    assert.equal(a.status, 200);
    assert.equal(a.body.role, 'editor');
    assert.equal(a.body.effectiveRole, 'viewer');
  });

  it('U3: the environment list reports the role the Studio acts with, shares included', async () => {
    const plain = session(`pl-${randomUUID()}`, 'viewer', 'plain@example.com');
    const asVi = await json(`${api.base}/api/environments`, { headers: as(vi) });
    assert.equal(asVi.status, 200, JSON.stringify(asVi.body));
    assert.equal(asVi.body.roles[env], 'editor', 'editor share raises the viewer here');
    const asPlain = await json(`${api.base}/api/environments`, { headers: as(plain) });
    if (asPlain.body.roles && env in asPlain.body.roles) assert.equal(asPlain.body.roles[env], 'viewer');
    const asAdmin = await json(`${api.base}/api/environments`, { headers: admin });
    assert.equal(asAdmin.body.roles[env], 'admin');
  });

  it('U3: a viewer may create a personal token capped at viewer scopes (a share does not raise it)', async () => {
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    const workspaceId = list.body.workspaces[0].id;
    const ok = await json(`${api.base}/api/auth/tokens`, { method: 'POST', headers: as(vi), body: JSON.stringify({ name: 'vi-read', scopes: ['read'], workspaceId }) });
    assert.ok(ok.status === 200 || ok.status === 201, JSON.stringify(ok.body));
    const beyond = await json(`${api.base}/api/auth/tokens`, { method: 'POST', headers: as(vi), body: JSON.stringify({ name: 'vi-write', scopes: ['write'], workspaceId }) });
    assert.equal(beyond.status, 403);
    assert.equal(beyond.body.reason, 'scope_exceeds_role');
  });

  it('U10: Settings → Members & invites lists members with their roles', async () => {
    const r = await json(`${api.base}/api/invitations`, { headers: admin });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const m = r.body.members.find((x) => x.email === 'vi@example.com');
    assert.ok(m, JSON.stringify(r.body.members));
    assert.equal(m.role, 'editor');
    assert.equal(m.resourceId, 'f1');
  });

  it('decision 7: deleting a folder or an environment drops its shares and revokes open invites (audited)', async () => {
    const sub = `f2-${randomUUID()}`;
    const m = session(sub, 'viewer', 'f2@example.com');
    await share(api, env, 'f2', 'f2@example.com', m);
    const pending = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ resourceType: 'folder', resourceId: 'f2', environmentId: env, emails: ['later@example.com'] })
    });
    assert.equal(pending.status, 201);
    const addRoute = (s) =>
      json(`${api.base}/api/environments/${env}/routes`, { method: 'POST', headers: { ...as(s), 'If-Match': '*' }, body: JSON.stringify({ method: 'GET', path: `/d7-${randomUUID().slice(0, 6)}` }) });
    assert.equal((await addRoute(m)).status, 201);
    const cur = await json(`${api.base}/api/environments/${env}`, { headers: admin });
    const put = await json(`${api.base}/api/environments/${env}`, {
      method: 'PUT',
      headers: { ...admin, 'If-Match': '*' },
      body: JSON.stringify({ folders: cur.body.environment.folders.filter((f) => f.id !== 'f2') })
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal((await addRoute(m)).status, 403, 'the folder share is gone');
    const all = await json(`${api.base}/api/invitations`, { headers: admin });
    assert.equal(all.body.invitations.find((i) => i.id === pending.body.invitations[0].invitation.id).status, 'revoked');

    // a whole environment
    const other = await setupEnv(api, 'Doomed', 4512, ['g1']);
    const sub2 = `g1-${randomUUID()}`;
    const g = session(sub2, 'viewer', 'g1@example.com');
    await share(api, other.env, 'g1', 'g1@example.com', g);
    const p2 = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ resourceType: 'environment', resourceId: other.env, emails: ['later2@example.com'] })
    });
    assert.equal(p2.status, 201);
    const del = await json(`${api.base}/api/environments/${other.env}`, { method: 'DELETE', headers: { ...admin, 'If-Match': '*' } });
    assert.equal(del.status, 204);
    const after = await json(`${api.base}/api/invitations`, { headers: admin });
    assert.equal(after.body.invitations.find((i) => i.id === p2.body.invitations[0].invitation.id).status, 'revoked');
    const audit = await json(`${api.base}/api/audit?limit=500`, { headers: admin });
    assert.ok(audit.body.entries.filter((e) => e.tool === 'sharing.cleanup').length >= 2);
  });
});

describe('H1: file-backed server mode keeps disables and roles across a restart', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mockora-h1-'));
  let api;
  after(async () => {
    await api?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('a disabled inviter stays disabled, and their invites stay unusable', async () => {
    const opts = { port: 4502, dataDir, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_EMAIL_PROVIDER: 'log' } };
    api = await startApi(opts);
    const { env } = await setupEnv(api, 'H1', 4513, ['f1']);
    const sub = `inv-${randomUUID()}`;
    const inviter = session(sub, 'editor', 'inviter@example.com');
    const r = await json(`${api.base}/api/invitations`, {
      method: 'POST',
      headers: as(inviter),
      body: JSON.stringify({ resourceType: 'folder', resourceId: 'f1', environmentId: env, emails: ['h1@example.com'], role: 'editor' })
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const token = tokenOf(r.body.invitations[0].link);
    const off = await json(`${api.base}/api/auth/principals/${encodeURIComponent(`session:${sub}`)}`, { method: 'PUT', headers: admin, body: JSON.stringify({ disabled: true }) });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const invitee = session(`h1-${randomUUID()}`, 'viewer', 'h1@example.com');
    const accept = () => json(`${api.base}/api/invitations/accept`, { method: 'POST', headers: as(invitee), body: JSON.stringify({ token }) });
    assert.equal((await accept()).body.reason, 'inviter_inactive');

    await api.stop({ keepData: true });
    api = await startApi(opts);
    const after = await accept();
    assert.equal(after.status, 403);
    assert.equal(after.body.reason, 'inviter_inactive');
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(inviter) })).status, 401, 'the disabled session stays rejected');
  });
});

describe('sharing lows: rate-limit batches and desktop PATCH', () => {
  let api;
  let desktop;
  before(async () => {
    api = await startApi({ port: 4503, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_INVITE_RATE_LIMIT: '2' } });
    desktop = await startApi({ port: 4504, env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: undefined } });
  });
  after(async () => {
    await api?.stop();
    await desktop?.stop();
  });

  it('L4: a refused batch spends none of the inviter\'s limit', async () => {
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    const ws = list.body.workspaces[0].id;
    const ed = session(`rl-${randomUUID()}`, 'editor', 'rl@example.com');
    const send = (emails) => json(`${api.base}/api/invitations`, { method: 'POST', headers: as(ed), body: JSON.stringify({ resourceType: 'workspace', resourceId: ws, emails }) });
    assert.equal((await send(['a@example.com', 'b@example.com', 'c@example.com'])).status, 429);
    assert.equal((await send(['a@example.com'])).status, 201);
    assert.equal((await send(['b@example.com'])).status, 201);
    assert.equal((await send(['c@example.com'])).status, 429);
  });

  it('L5: PATCH share members on desktop is 409 like every sharing route', async () => {
    const r = await json(`${desktop.base}/api/shares/members`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'sharing_requires_server_mode');
  });
});
