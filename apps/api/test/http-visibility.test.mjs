#!/usr/bin/env node
/**
 * F1: one visibility rule for every list (organizations, workspaces,
 * environments, runtime statuses, the gateway list and the SSE stream).
 * A share-only session sees only what its shares reach, totals and cursors
 * included; an instance viewer sees everything; a workspace token stays
 * limited to its workspace.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey, wait } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const as = (secret) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json' });

function session(sub, role, email) {
  const iat = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ sub, role, email, emailVerified: true, name: sub, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
  return ['mks', body, createHmac('sha256', ADMIN).update(body).digest('base64url')].join('.');
}
const tokenOf = (link) => decodeURIComponent(new URL(link).hash.replace(/^#token=/, ''));

describe('list visibility for share-only sessions (F1)', () => {
  let api;
  const url = (p) => `${api.base}${p}`;
  const ids = {};
  const editor = session(`ed-${randomUUID()}`, 'editor', 'ed@example.com');
  const invitee = session(`in-${randomUUID()}`, 'viewer', 'invitee@example.com');
  const folderInvitee = session(`fi-${randomUUID()}`, 'viewer', 'folder@example.com');
  const plainViewer = session(`pv-${randomUUID()}`, 'viewer', 'plain@example.com');
  const adminAssigned = session(`aa-${randomUUID()}`, 'viewer', 'assigned@example.com');
  let wsToken;

  const post = async (p, body, headers = admin) => {
    const r = await json(url(p), { method: 'POST', headers, body: JSON.stringify(body) });
    assert.ok(r.status < 300, `${p}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };

  async function share(resource, email, who) {
    const r = await post('/api/invitations', { ...resource, emails: [email], role: 'viewer' }, as(editor));
    const accepted = await json(url('/api/invitations/accept'), {
      method: 'POST',
      headers: as(who),
      body: JSON.stringify({ token: tokenOf(r.invitations[0].link) })
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  }

  before(async () => {
    api = await startApi({
      port: 4622,
      env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_EMAIL_PROVIDER: 'log', MOCKORA_PUBLIC_URL: 'https://studio.example.com', RATE_LIMIT_MAX: '100000' }
    });
    ids.orgA = (await post('/api/organizations', { name: 'Alpha Org' })).id;
    ids.orgB = (await post('/api/organizations', { name: 'Beta Org' })).id;
    ids.orgC = (await post('/api/organizations', { name: 'Gamma Org' })).id;
    ids.wsA1 = (await post('/api/workspaces', { organizationId: ids.orgA, name: 'Alpha Shared' })).id;
    ids.wsA2 = (await post('/api/workspaces', { organizationId: ids.orgA, name: 'Alpha Hidden' })).id;
    ids.wsB = (await post('/api/workspaces', { organizationId: ids.orgB, name: 'Beta Hidden' })).id;
    ids.wsC = (await post('/api/workspaces', { organizationId: ids.orgC, name: 'Gamma Whole' })).id;
    ids.envA1 = (await post('/api/environments', { name: 'Shared Env', port: 4631, workspaceId: ids.wsA1 })).id;
    ids.envA2 = (await post('/api/environments', { name: 'Hidden Env', port: 4632, workspaceId: ids.wsA2 })).id;
    ids.envB = (await post('/api/environments', { name: 'Other Org Env', port: 4633, workspaceId: ids.wsB })).id;
    ids.envC = (await post('/api/environments', { name: 'Gamma Env', port: 4634, workspaceId: ids.wsC })).id;
    const folders = await json(url(`/api/environments/${ids.envA1}`), {
      method: 'PUT',
      headers: { ...admin, 'If-Match': '*' },
      body: JSON.stringify({ folders: [{ id: 'f-one', name: 'One', sortOrder: 0 }] })
    });
    assert.equal(folders.status, 200, JSON.stringify(folders.body));
    await share({ resourceType: 'environment', resourceId: ids.envA1, environmentId: ids.envA1 }, 'invitee@example.com', invitee);
    await share({ resourceType: 'folder', resourceId: 'f-one', environmentId: ids.envA1 }, 'folder@example.com', folderInvitee);
    // a viewer an admin assigned explicitly is an instance viewer even with a share
    await json(url('/api/organizations'), { headers: as(adminAssigned) });
    const assigned = await json(url(`/api/auth/principals/${encodeURIComponent(`session:${JSON.parse(Buffer.from(adminAssigned.split('.')[1], 'base64url')).sub}`)}`), {
      method: 'PUT',
      headers: as(session('root', 'admin', 'root@example.com')),
      body: JSON.stringify({ role: 'viewer' })
    });
    assert.ok(assigned.status < 300, JSON.stringify(assigned.body));
    await share({ resourceType: 'environment', resourceId: ids.envA1, environmentId: ids.envA1 }, 'assigned@example.com', adminAssigned);
    const tok = await json(url('/api/auth/tokens'), {
      method: 'POST',
      headers: as(editor),
      body: JSON.stringify({ name: 'ws', scopes: ['read'], workspaceId: ids.wsB })
    });
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    wsToken = tok.body.secret ?? tok.body.token?.secret ?? tok.body.value;
    assert.ok(typeof wsToken === 'string' && wsToken.length > 10, 'workspace token minted');
  });
  after(async () => {
    await api?.stop();
  });

  const names = (rows) => rows.map((r) => r.name).sort();

  it('an environment share: unpaged, paged and q lists show only its org and workspace, totals included', async () => {
    for (const who of [invitee, folderInvitee]) {
      const orgs = await json(url('/api/organizations'), { headers: as(who) });
      assert.deepEqual(names(orgs.body.organizations), ['Alpha Org']);
      const wss = await json(url('/api/workspaces'), { headers: as(who) });
      assert.deepEqual(names(wss.body.workspaces), ['Alpha Shared']);
      const pagedOrgs = await json(url('/api/organizations?limit=1'), { headers: as(who) });
      assert.deepEqual(names(pagedOrgs.body.organizations), ['Alpha Org']);
      assert.equal(pagedOrgs.body.total, 1);
      assert.equal(pagedOrgs.body.nextCursor ?? null, null);
      assert.equal(pagedOrgs.body.organizations[0].workspaceCount, 1);
      const pagedWs = await json(url('/api/workspaces?limit=50&sort=recent'), { headers: as(who) });
      assert.deepEqual(names(pagedWs.body.workspaces), ['Alpha Shared']);
      assert.equal(pagedWs.body.total, 1);
      assert.equal(pagedWs.body.workspaces[0].environmentCount, 1);
      for (const q of ['org', 'beta', 'hidden', 'gamma']) {
        const found = await json(url(`/api/organizations?q=${q}&limit=20`), { headers: as(who) });
        assert.deepEqual(names(found.body.organizations), q === 'org' ? ['Alpha Org'] : [], `orgs q=${q}`);
        assert.equal(found.body.total, q === 'org' ? 1 : 0);
        const w = await json(url(`/api/workspaces?q=${q}&limit=20`), { headers: as(who) });
        assert.equal(w.body.total, q === 'hidden' ? 0 : w.body.workspaces.length);
        assert.ok(!names(w.body.workspaces).some((n) => /Hidden|Gamma|Beta/.test(n)), `ws q=${q}`);
      }
      const byOrg = await json(url(`/api/workspaces?organizationId=${ids.orgB}`), { headers: as(who) });
      assert.deepEqual(byOrg.body.workspaces, []);
    }
  });

  it('/api/environments, runtime statuses and the gateway list follow the same rule', async () => {
    const list = await json(url('/api/environments'), { headers: as(invitee) });
    assert.equal(list.status, 200);
    assert.deepEqual(names(list.body.environments), ['Shared Env']);
    assert.deepEqual(names(list.body.workspaces), ['Alpha Shared']);
    assert.deepEqual(names(list.body.organizations), ['Alpha Org']);
    assert.deepEqual(Object.keys(list.body.roles), [ids.envA1]);
    const statuses = await json(url('/api/runtime/statuses'), { headers: as(invitee) });
    assert.deepEqual(statuses.body.statuses.map((s) => s.environmentId), [ids.envA1]);
    const gateway = await json(url('/api/gateway/routes'), { headers: as(invitee) });
    assert.deepEqual(gateway.body.routes.map((r) => r.environmentId), [ids.envA1]);
  });

  it('a whole-workspace share shows that workspace (and its org) even with no other share', async () => {
    const carol = session(`ca-${randomUUID()}`, 'viewer', 'carol@example.com');
    await share({ resourceType: 'workspace', resourceId: ids.wsC }, 'carol@example.com', carol);
    const wss = await json(url('/api/workspaces?limit=10'), { headers: as(carol) });
    assert.deepEqual(names(wss.body.workspaces), ['Gamma Whole']);
    const orgs = await json(url('/api/organizations'), { headers: as(carol) });
    assert.deepEqual(names(orgs.body.organizations), ['Gamma Org']);
    const envs = await json(url('/api/environments'), { headers: as(carol) });
    assert.deepEqual(names(envs.body.environments), ['Gamma Env']);
  });

  it('an instance viewer (no shares), an admin-assigned viewer with a share, an editor and an admin key see everything', async () => {
    for (const who of [plainViewer, adminAssigned, editor, ADMIN]) {
      const orgs = await json(url('/api/organizations?limit=50'), { headers: as(who) });
      assert.equal(orgs.body.total, 4, `orgs for ${who.slice(0, 6)}`); // + the default org
      const wss = await json(url('/api/workspaces?limit=50'), { headers: as(who) });
      assert.equal(wss.body.total, 5);
      const envs = await json(url('/api/environments'), { headers: as(who) });
      assert.equal(envs.body.environments.length, 4);
    }
  });

  it('a workspace-scoped token still sees only its own organization and workspace', async () => {
    const orgs = await json(url('/api/organizations'), { headers: as(wsToken) });
    assert.deepEqual(names(orgs.body.organizations), ['Beta Org']);
    const wss = await json(url('/api/workspaces?limit=20'), { headers: as(wsToken) });
    assert.deepEqual(names(wss.body.workspaces), ['Beta Hidden']);
    assert.equal(wss.body.total, 1);
    const envs = await json(url('/api/environments'), { headers: as(wsToken) });
    assert.deepEqual(names(envs.body.environments), ['Other Org Env']);
  });

  it('the admin invitation and member lists name what was shared (no bare ids)', async () => {
    const r = await json(url('/api/invitations'), { headers: as(session(`root-${randomUUID()}`, 'admin', 'root@example.com')) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const byType = (rows, type) => rows.filter((m) => m.resourceType === type).map((m) => m.resourceLabel);
    assert.ok(byType(r.body.members, 'environment').includes('Shared Env'));
    assert.ok(byType(r.body.members, 'folder').includes('One in Shared Env'));
    assert.ok(byType(r.body.members, 'workspace').includes('Gamma Whole'));
    assert.ok(r.body.invitations.every((i) => typeof i.resourceLabel === 'string' && i.resourceLabel.length > 0));
  });

  it('SSE: a share-only session hears about its environment and not about the others', async () => {
    const ctl = new AbortController();
    const res = await fetch(url('/api/events'), { headers: as(invitee), signal: ctl.signal });
    assert.equal(res.status, 200);
    let seen = '';
    const reader = res.body.getReader();
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          seen += Buffer.from(value).toString('utf8');
        }
      } catch {
        /* aborted */
      }
    })();
    const touch = (id, name) =>
      json(url(`/api/environments/${id}`), { method: 'PUT', headers: { ...admin, 'If-Match': '*' }, body: JSON.stringify({ name }) });
    assert.equal((await touch(ids.envA2, 'Hidden Env 2')).status, 200);
    assert.equal((await touch(ids.envA1, 'Shared Env')).status, 200);
    await wait(500);
    ctl.abort();
    await pump;
    assert.ok(seen.includes(ids.envA1), 'event for the shared environment arrives');
    assert.ok(!seen.includes(ids.envA2), 'no event for an environment it cannot list');
    assert.ok(!seen.includes(ids.envB));
  });
});

/**
 * F1 (by id): the list rule also holds for every route that addresses a
 * resource by id. The guard hides an environment, workspace or organization a
 * share-only session cannot see with the same 404 a missing id gets, for reads
 * and writes alike. The route table comes from the running API
 * (MOCKORA_ROUTE_MANIFEST) and every route in it must be classified here, so
 * a route added without the guard fails this file.
 */
describe('id routes for share-only sessions (F1, by id)', () => {
  let api;
  const url = (p) => `${api.base}${p}`;
  const ids = {};
  const editor = session(`ed-${randomUUID()}`, 'editor', 'ed2@example.com');
  const invitee = session(`in-${randomUUID()}`, 'viewer', 'invitee2@example.com');
  const dir = mkdtempSync(path.join(tmpdir(), 'mockora-vis-'));
  const manifestFile = path.join(dir, 'routes.json');
  let manifest;
  const missingId = randomUUID();

  const post = async (p, body, headers = admin) => {
    const r = await json(url(p), { method: 'POST', headers, body: JSON.stringify(body) });
    assert.ok(r.status < 300, `${p}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const call = (method, p, who = invitee, body) =>
    json(url(p), {
      method,
      headers: { ...as(who), 'If-Match': '*' },
      ...(body === undefined || method === 'GET' ? {} : { body: JSON.stringify(body) })
    });

  before(async () => {
    api = await startApi({
      port: 4650,
      env: {
        MOCKORA_ADMIN_API_KEY: ADMIN,
        MOCKORA_EMAIL_PROVIDER: 'log',
        MOCKORA_PUBLIC_URL: 'https://studio.example.com',
        MOCKORA_ROUTE_MANIFEST: manifestFile,
        RATE_LIMIT_MAX: '100000'
      }
    });
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    ids.orgA = (await post('/api/organizations', { name: 'Orders Org' })).id;
    ids.orgB = (await post('/api/organizations', { name: 'Other Org' })).id;
    ids.wsA = (await post('/api/workspaces', { organizationId: ids.orgA, name: 'Orders' })).id;
    ids.wsB = (await post('/api/workspaces', { organizationId: ids.orgB, name: 'Elsewhere' })).id;
    ids.shared = (await post('/api/environments', { name: 'Orders API', port: 4651, workspaceId: ids.wsA })).id;
    ids.sibling = (await post('/api/environments', { name: 'Users API', port: 4652, workspaceId: ids.wsA })).id;
    ids.other = (await post('/api/environments', { name: 'Other API', port: 4653, workspaceId: ids.wsB })).id;
    const invited = await post(
      '/api/invitations',
      { resourceType: 'environment', resourceId: ids.shared, environmentId: ids.shared, emails: ['invitee2@example.com'], role: 'editor' },
      as(editor)
    );
    const accepted = await json(url('/api/invitations/accept'), {
      method: 'POST',
      headers: as(invitee),
      body: JSON.stringify({ token: tokenOf(invited.invitations[0].link) })
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  });
  after(async () => {
    await api?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const fill = (template, id) => template.replace(/:id\b/, id).replace(':routeId', 'r1').replace(':logId', 'l1');
  const KIND = [
    [/^\/api\/environments\/:id(\/|$)/, 'environment'],
    [/^\/api\/workspaces\/:id(\/|$)/, 'workspace'],
    [/^\/api\/organizations\/:id(\/|$)/, 'organization']
  ];
  const kindOf = (p) => KIND.find(([re]) => re.test(p))?.[1] ?? null;
  /** Routes with a parameter that does not name an environment, workspace or organization. */
  const NOT_A_RESOURCE = new Set([
    'PATCH /api/auth/keys/:id',
    'DELETE /api/auth/keys/:id',
    'PUT /api/auth/principals/:principal',
    'DELETE /api/auth/tokens/:id',
    'DELETE /api/invitations/:id',
    'POST /api/invitations/:id/resend'
  ]);
  /** Routes without a path parameter that take a resource id in the query or body: guarded in their handler (see below). */
  const NAMES_A_RESOURCE = new Set([
    'GET /api/shares',
    'PATCH /api/shares/members',
    'DELETE /api/shares/members',
    'POST /api/invitations',
    'GET /api/invitations',
    'POST /api/auth/tokens',
    'GET /api/routes/search',
    'POST /api/environments',
    'POST /api/workspaces'
  ]);
  /** Routes that list or answer without naming one resource: lists are filtered (above) or admin-only, the rest are public. */
  const NO_RESOURCE_ID = new Set([
    'GET /api/gateway/routes',
    'GET /api/health/live',
    'GET /api/health',
    'GET /api/metrics',
    'GET /api/meta/templates',
    'GET /api/auth/status',
    'GET /api/auth/oidc/status',
    'GET /api/auth/oidc/login',
    'GET /api/auth/oidc/callback',
    'GET /api/auth/keys',
    'POST /api/auth/keys',
    'GET /api/auth/tokens',
    'GET /api/audit',
    'POST /api/invitations/accept',
    'GET /api/settings/email',
    'GET /api/events',
    'GET /api/organizations',
    'POST /api/organizations',
    'GET /api/workspaces',
    'GET /api/environments',
    'GET /api/runtime/statuses'
  ]);

  it('every registered route is classified: a new route without the guard fails here', () => {
    assert.ok(manifest.length >= 60, `only ${manifest.length} routes in the manifest`);
    const unclassified = manifest
      .map((r) => `${r.method} ${r.path}`)
      .filter((key) => {
        const pathOf = key.split(' ')[1];
        if (kindOf(pathOf)) return false;
        return !NOT_A_RESOURCE.has(key) && !NAMES_A_RESOURCE.has(key) && !NO_RESOURCE_ID.has(key);
      });
    assert.deepEqual(
      unclassified,
      [],
      'classify each new route: put its :id under /api/environments, /api/workspaces or /api/organizations (the policy guard then hides it), or list it in this test with the reason'
    );
    const have = new Set(manifest.map((r) => `${r.method} ${r.path}`));
    for (const key of [...NOT_A_RESOURCE, ...NAMES_A_RESOURCE, ...NO_RESOURCE_ID]) assert.ok(have.has(key), `${key} is listed here but is not registered`);
    assert.ok(manifest.filter((r) => kindOf(r.path)).length >= 30, 'the id-addressed routes are in the manifest');
  });

  it('every environment, workspace and organization route answers a hidden id with the same 404 as a missing one', async () => {
    const hidden = {
      environment: [ids.sibling, ids.other],
      workspace: [ids.wsB],
      organization: [ids.orgB]
    };
    const covered = [];
    for (const r of manifest) {
      const kind = kindOf(r.path);
      if (!kind) continue;
      for (const id of hidden[kind]) {
        const body = r.method === 'GET' || r.method === 'DELETE' ? undefined : {};
        const got = await call(r.method, fill(r.path, id), invitee, body);
        const missing = await call(r.method, fill(r.path, missingId), invitee, body);
        assert.equal(got.status, 404, `${r.method} ${r.path} (${kind} ${id}) -> ${got.status} ${JSON.stringify(got.body)}`);
        assert.deepEqual(got.body, { error: 'Not found', reason: 'not_found' }, `${r.method} ${r.path}`);
        assert.deepEqual(missing.body, got.body, `${r.method} ${r.path}: a missing id and a hidden one must look the same`);
      }
      covered.push(`${r.method} ${r.path}`);
    }
    assert.ok(covered.length >= 30, `covered ${covered.length} routes`);
  });

  it('what the share reaches still works, and a visible but forbidden action stays 403', async () => {
    const own = await call('GET', `/api/environments/${ids.shared}`);
    assert.equal(own.status, 200);
    assert.equal((own.body.environment ?? own.body).id, ids.shared);
    assert.equal((await call('GET', `/api/environments/${ids.shared}/export/json`)).status, 200);
    assert.equal((await call('GET', `/api/environments/${ids.shared}/export/openapi`)).status, 200);
    assert.equal((await call('GET', `/api/workspaces/${ids.wsA}/egress`)).status, 200, 'its own workspace');
    // destructive routes are never raised by a share: forbidden (403), not hidden
    const wipe = await call('DELETE', `/api/environments/${ids.shared}/logs`);
    assert.equal(wipe.status, 403, JSON.stringify(wipe.body));
    const del = await call('DELETE', `/api/environments/${ids.shared}`);
    assert.equal(del.status, 403, JSON.stringify(del.body));
  });

  it('sharing and token routes answer a hidden resource like a missing one', async () => {
    for (const kind of [
      { resourceType: 'environment', resourceId: ids.sibling },
      { resourceType: 'environment', resourceId: ids.other },
      { resourceType: 'workspace', resourceId: ids.wsB },
      { resourceType: 'folder', resourceId: 'f', environmentId: ids.other }
    ]) {
      const q = new URLSearchParams(kind).toString();
      const gone = { ...kind, resourceId: kind.resourceType === 'folder' ? 'f' : missingId, ...(kind.environmentId ? { environmentId: missingId } : {}) };
      const gq = new URLSearchParams(gone).toString();
      for (const p of ['/api/shares', '/api/invitations']) {
        const hid = await call('GET', `${p}?${q}`);
        const mis = await call('GET', `${p}?${gq}`);
        assert.equal(hid.status, 404, `GET ${p}?${q} -> ${hid.status} ${JSON.stringify(hid.body)}`);
        assert.deepEqual(hid.body, mis.body, `GET ${p}: hidden and missing look the same`);
      }
      for (const [method, p] of [['POST', '/api/invitations'], ['PATCH', '/api/shares/members'], ['DELETE', '/api/shares/members']]) {
        const hid = await call(method, p, invitee, { ...kind, emails: ['x@example.com'], role: 'viewer', principal: 'session:x' });
        const mis = await call(method, p, invitee, { ...gone, emails: ['x@example.com'], role: 'viewer', principal: 'session:x' });
        assert.equal(hid.status, 404, `${method} ${p} ${JSON.stringify(kind)} -> ${hid.status} ${JSON.stringify(hid.body)}`);
        assert.deepEqual(hid.body, mis.body, `${method} ${p}: hidden and missing look the same`);
      }
    }
    // the shared environment itself resolves (the invitee is an editor on it)
    const own = await call('GET', `/api/shares?resourceType=environment&resourceId=${ids.shared}`);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    // a personal token cannot be scoped to a workspace the person cannot see
    const hiddenTok = await call('POST', '/api/auth/tokens', invitee, { name: 't', scopes: ['read'], workspaceId: ids.wsB });
    const missingTok = await call('POST', '/api/auth/tokens', invitee, { name: 't', scopes: ['read'], workspaceId: missingId });
    assert.equal(hiddenTok.status, 400, JSON.stringify(hiddenTok.body));
    assert.deepEqual(hiddenTok.body, missingTok.body);
    const ownTok = await call('POST', '/api/auth/tokens', invitee, { name: 't', scopes: ['read'], workspaceId: ids.wsA });
    assert.equal(ownTok.status, 201, JSON.stringify(ownTok.body));
  });

  it('creating inside a hidden workspace or organization is refused the same way as inside a missing one', async () => {
    for (const [p, field] of [['/api/environments', 'workspaceId'], ['/api/workspaces', 'organizationId']]) {
      const hid = await call('POST', p, invitee, { name: 'x', port: 4659, [field]: field === 'workspaceId' ? ids.wsB : ids.orgB });
      const mis = await call('POST', p, invitee, { name: 'x', port: 4659, [field]: missingId });
      assert.ok(hid.status >= 400, `${p} -> ${hid.status}`);
      assert.equal(hid.status, mis.status);
      assert.deepEqual(hid.body, mis.body);
    }
  });

  it('route search lists only what the shares reach and hides a hidden workspace filter', async () => {
    for (const id of [ids.shared, ids.sibling, ids.other]) {
      const r = await json(url(`/api/environments/${id}/routes`), {
        method: 'POST',
        headers: { ...admin, 'If-Match': '*' },
        body: JSON.stringify({ method: 'GET', path: '/probe-search', name: 'probe-search' })
      });
      assert.ok(r.status < 300, `seed route: ${r.status} ${JSON.stringify(r.body)}`);
    }
    const adminHits = await json(url('/api/routes/search?q=probe-search'), { headers: as(ADMIN) });
    assert.equal(adminHits.body.count, 3, JSON.stringify(adminHits.body));
    const mine = await call('GET', '/api/routes/search?q=probe-search');
    assert.equal(mine.status, 200);
    assert.deepEqual([...new Set(mine.body.routes.map((h) => h.environmentId))], [ids.shared]);
    assert.equal(mine.body.count, 1);
    const hid = await call('GET', `/api/routes/search?q=probe-search&workspaceId=${ids.wsB}`);
    const mis = await call('GET', `/api/routes/search?q=probe-search&workspaceId=${missingId}`);
    assert.equal(hid.status, 404);
    assert.deepEqual(hid.body, mis.body);
  });

  it('/m is the public data plane: an unknown id and a stopped mock answer identically', async () => {
    const unknown = await json(url(`/m/${missingId}/anything`));
    const stopped = await json(url(`/m/${ids.sibling}/anything`));
    assert.equal(unknown.status, 404);
    assert.equal(stopped.status, 404);
    assert.equal(unknown.body.reason, 'mock_not_found');
    assert.deepEqual(stopped.body, unknown.body, 'no way to tell a stopped mock from an id that does not exist');
    assert.doesNotMatch(JSON.stringify(unknown.body), new RegExp(ids.sibling));
    assert.equal(unknown.headers.get('retry-after'), null);
    // no sign-in is needed: it is the same for a signed-in caller and an anonymous one
    const signed = await json(url(`/m/${ids.sibling}/anything`), { headers: as(invitee) });
    assert.deepEqual(signed.body, unknown.body);
  });
});
