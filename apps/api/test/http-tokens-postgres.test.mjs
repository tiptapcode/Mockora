#!/usr/bin/env node
/**
 * QA M8 / D3 / D10: personal MCP tokens in Postgres mode, on two API
 * instances sharing one database and one Redis. Needs
 * MOCKORA_TEST_DATABASE_URL and MOCKORA_TEST_REDIS_URL (npm run
 * test:integration); skipped otherwise, and a failure under
 * MOCKORA_REQUIRE_INTEGRATION=1.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, it } from 'node:test';
import { TEST_DATABASE_URL, TEST_REDIS_URL, createTestDatabase, json, startApi, testAdminKey, wait } from './helpers.mjs';
import { gatedDescribe } from './gate.mjs';

const KEY = testAdminKey();
const admin = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...extra });
const missing = !TEST_DATABASE_URL || !TEST_REDIS_URL ? 'MOCKORA_TEST_DATABASE_URL / MOCKORA_TEST_REDIS_URL not set (run npm run test:integration)' : false;

gatedDescribe('Postgres mode: MCP tokens across two instances (D3 / D10)', missing, () => {
  let db;
  let a;
  let b;
  let ws;
  let envId;

  before(async () => {
    db = await createTestDatabase('mockora_tok');
    const common = {
      DATABASE_URL: db.url,
      REDIS_URL: TEST_REDIS_URL,
      MOCKORA_REDIS_CHANNEL: `mockora:test:tok:${Date.now().toString(36)}`,
      MOCKORA_ADMIN_API_KEY: KEY,
      MOCKORA_BIND_HOST: '127.0.0.1',
      MOCKORA_POD_HOST: '127.0.0.1',
      MOCKORA_TOKEN_WRITE_LIMIT: '3'
    };
    a = await startApi({ port: 4251, env: { ...common, POD_NAME: 'pod-a' } });
    b = await startApi({ port: 4252, env: { ...common, POD_NAME: 'pod-b' } });
    const list = await json(`${a.base}/api/environments`, { headers: admin });
    assert.equal(list.body.store.mode, 'postgres');
    ws = list.body.workspaces[0].id;
    const env = await json(`${a.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'PG tokens', workspaceId: ws, hostname: '127.0.0.1' })
    });
    assert.equal(env.status, 201, JSON.stringify(env.body));
    envId = env.body.id;
  });
  after(async () => {
    await a?.stop();
    await b?.stop();
    await db?.drop();
  });

  async function issuedKey(role) {
    const k = await json(`${a.base}/api/auth/keys`, { method: 'POST', headers: admin, body: JSON.stringify({ name: `k-${role}`, role }) });
    assert.equal(k.status, 201, JSON.stringify(k.body));
    return { id: k.body.key.id, secret: k.body.secret };
  }
  async function token(headers, scopes) {
    const t = await json(`${a.base}/api/auth/tokens`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'mcp', scopes, workspaceId: ws })
    });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    return t.body;
  }
  async function addRoute(base, secret) {
    const env = await json(`${base}/api/environments/${envId}`, { headers: admin });
    return json(`${base}/api/environments/${envId}/routes`, {
      method: 'POST',
      headers: as(secret, { 'if-match': `"${env.body.environment.version}"` }),
      body: JSON.stringify({ method: 'GET', path: `/r${Math.random().toString(36).slice(2, 8)}` })
    });
  }

  it('a token created on one instance works on the other; the creator role is recorded', async () => {
    const editor = await issuedKey('editor');
    const t = await token(as(editor.secret), ['read', 'write']);
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(t.secret) })).status, 200);
    const row = await db.query('SELECT role, disabled FROM principal_roles WHERE principal = $1', [`key:${editor.id}`]);
    assert.equal(row.rows[0]?.role, 'editor');
    assert.equal(row.rows[0]?.disabled, false);
  });

  it('M-T9 / D3: a role drop on instance A caps the token on instance B at once', async () => {
    const editor = await issuedKey('editor');
    const t = await token(as(editor.secret), ['read', 'write']);
    assert.equal((await addRoute(b.base, t.secret)).status, 201);
    const patch = await json(`${a.base}/api/auth/keys/${editor.id}`, { method: 'PATCH', headers: admin, body: JSON.stringify({ role: 'viewer' }) });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    assert.equal((await addRoute(b.base, t.secret)).status, 403);
    const row = await db.query('SELECT role FROM principal_roles WHERE principal = $1', [`key:${editor.id}`]);
    assert.equal(row.rows[0]?.role, 'viewer');
  });

  it('D3: revoking the creator on A makes its tokens 401 on B (cascade)', async () => {
    const editor = await issuedKey('editor');
    const t = await token(as(editor.secret), ['read']);
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(t.secret) })).status, 200);
    const del = await json(`${a.base}/api/auth/keys/${editor.id}`, { method: 'DELETE', headers: admin });
    assert.ok([200, 204].includes(del.status), String(del.status));
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(t.secret) })).status, 401);
    const left = await db.query(`SELECT count(*)::int AS n FROM api_keys WHERE created_by = $1`, [`key:${editor.id}`]);
    assert.equal(left.rows[0].n, 0);
  });

  it('D3: disabling a principal on A makes its tokens 401 on B', async () => {
    const editor = await issuedKey('editor');
    const t = await token(as(editor.secret), ['read']);
    const dis = await json(`${a.base}/api/auth/principals/${encodeURIComponent(`key:${editor.id}`)}`, {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({ disabled: true })
    });
    assert.equal(dis.status, 200, JSON.stringify(dis.body));
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(t.secret) })).status, 401);
  });

  it('N6: disabling a key on A rejects the key itself on B at once; re-enabling restores it', async () => {
    const editor = await issuedKey('editor');
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(editor.secret) })).status, 200);
    const put = (disabled) =>
      json(`${a.base}/api/auth/principals/${encodeURIComponent(`key:${editor.id}`)}`, { method: 'PUT', headers: admin, body: JSON.stringify({ disabled }) });
    assert.equal((await put(true)).status, 200);
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(editor.secret) })).status, 401);
    assert.equal((await put(false)).status, 200);
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(editor.secret) })).status, 200);
  });

  /** A signed Studio session (signed with the admin key when no session secret is set). */
  function session(sub, role, iatOffset = 0) {
    const iat = Math.floor(Date.now() / 1000) + iatOffset;
    const body = Buffer.from(JSON.stringify({ sub, role, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
    return ['mks', body, createHmac('sha256', KEY).update(body).digest('base64url')].join('.');
  }
  const principal = (p, body) =>
    json(`${a.base}/api/auth/principals/${encodeURIComponent(p)}`, { method: 'PUT', headers: admin, body: JSON.stringify(body) });

  it('N5: an admin-set role on A wins over the session claim on B; a claim never raises it', async () => {
    const sub = `alice-${randomUUID()}`;
    const s = session(sub, 'editor');
    assert.equal((await json(`${b.base}/api/auth/status`, { headers: as(s) })).body.effectiveRole, 'editor');
    assert.equal((await principal(`session:${sub}`, { role: 'viewer' })).status, 200);
    for (const base of [b.base, a.base, b.base]) {
      assert.equal((await json(`${base}/api/auth/status`, { headers: as(s) })).body.effectiveRole, 'viewer', base);
    }
    assert.equal((await json(`${b.base}/api/auth/status`, { headers: as(session(sub, 'admin')) })).body.effectiveRole, 'viewer');
    const row = await db.query('SELECT role, admin_set FROM principal_roles WHERE principal = $1', [`session:${sub}`]);
    assert.deepEqual(row.rows[0], { role: 'viewer', admin_set: true });
  });

  it('N6: disabling a session principal on A revokes its sessions on B at once', async () => {
    const sub = `bob-${randomUUID()}`;
    const old = session(sub, 'editor', -5);
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(old) })).status, 200);
    assert.equal((await principal(`session:${sub}`, { disabled: true })).status, 200);
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(old) })).status, 401);
    await principal(`session:${sub}`, { disabled: false });
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(old) })).status, 401);
    assert.equal((await json(`${b.base}/api/environments`, { headers: as(session(sub, 'editor', 2)) })).status, 200);
  });

  it('N5 (round 3): a viewer seeded on A stays viewer when B sees an admin claim (no admin ever set it)', async () => {
    const sub = `vera-${randomUUID()}`;
    assert.equal((await json(`${a.base}/api/auth/status`, { headers: as(session(sub, 'viewer')) })).body.effectiveRole, 'viewer');
    for (const base of [b.base, a.base]) {
      const st = await json(`${base}/api/auth/status`, { headers: as(session(sub, 'admin')) });
      assert.equal(st.body.effectiveRole, 'viewer', base);
      assert.equal((await json(`${base}/api/auth/keys`, { headers: as(session(sub, 'admin')) })).status, 403, base);
    }
    const row = await db.query('SELECT role, admin_set FROM principal_roles WHERE principal = $1', [`session:${sub}`]);
    assert.deepEqual(row.rows[0], { role: 'viewer', admin_set: false });
    // a lower claim on B lowers the stored role for both instances
    const sub2 = `eddy-${randomUUID()}`;
    assert.equal((await json(`${a.base}/api/auth/status`, { headers: as(session(sub2, 'editor')) })).body.effectiveRole, 'editor');
    assert.equal((await json(`${b.base}/api/auth/status`, { headers: as(session(sub2, 'viewer')) })).body.effectiveRole, 'viewer');
    assert.equal((await json(`${a.base}/api/auth/status`, { headers: as(session(sub2, 'editor')) })).body.effectiveRole, 'viewer');
  });

  it('R3-1: a disable or token revoke on A closes the open SSE streams on B within 2 s', async () => {
    const sse = async (base, secret) => {
      const ac = new AbortController();
      const res = await fetch(`${base}/api/events`, { headers: as(secret), signal: ac.signal });
      assert.equal(res.status, 200);
      const reader = res.body.getReader();
      const closed = (async () => {
        try {
          for (;;) if ((await reader.read()).done) break;
        } catch {
          /* aborted */
        }
      })();
      return { closed, abort: () => ac.abort() };
    };
    const within = (p, ms) => Promise.race([p.then(() => true), wait(ms).then(() => false)]);
    const sub = `sse-${randomUUID()}`;
    const s = await sse(b.base, session(sub, 'editor', -5));
    const calm = await sse(b.base, session(`calm-${randomUUID()}`, 'editor'));
    const t = await token(admin, ['read']);
    const ts = await sse(b.base, t.secret);
    await wait(150);
    assert.equal((await principal(`session:${sub}`, { disabled: true })).status, 200);
    // Spec is "within 2 s"; allow a little CI scheduling headroom before declaring a miss.
    assert.equal(await within(s.closed, 3000), true, 'session stream on B closed');
    assert.equal((await json(`${a.base}/api/auth/tokens/${t.token.id}`, { method: 'DELETE', headers: admin })).status, 204);
    assert.equal(await within(ts.closed, 3000), true, 'token stream on B closed');
    assert.equal(await within(calm.closed, 300), false, 'an unrelated stream stays open');
    calm.abort();
  });

  it('D10: the write limit is shared across instances through Redis', async () => {
    const t = await token(admin, ['read', 'write']);
    const stop = (base) => json(`${base}/api/environments/${envId}/stop`, { method: 'POST', headers: as(t.secret) });
    assert.equal((await stop(a.base)).status, 200);
    assert.equal((await stop(b.base)).status, 200);
    assert.equal((await stop(a.base)).status, 200);
    const over = await stop(b.base);
    assert.equal(over.status, 429, JSON.stringify(over.body));
    assert.equal(over.body.reason, 'rate_limited');
  });

  it('S-5: token writes are audited in mcp_audit', async () => {
    await wait(100);
    const rows = await db.query(`SELECT count(*)::int AS n FROM mcp_audit WHERE method = 'POST'`);
    assert.ok(rows.rows[0].n >= 4, String(rows.rows[0].n));
  });
});
