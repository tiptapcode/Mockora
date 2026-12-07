#!/usr/bin/env node
/**
 * MCP QA round 3 (6b1a8e3): N5 claims never raise a stored role, R3-1 open
 * SSE streams close on disable / revoke / cascade, R3-2 verify secret-header
 * matchers, R3-3 validation and no internal error text, R3-4 auth before the
 * body is read, R3-6 journal page clamp. Server (file) mode, one instance;
 * the two-instance Postgres variants are in http-tokens-postgres.test.mjs.
 */
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey, wait } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...extra });

/** A signed Studio session (the server signs with the admin key when no session secret is set). */
function session(sub, role, iatOffset = 0) {
  const iat = Math.floor(Date.now() / 1000) + iatOffset;
  const body = Buffer.from(JSON.stringify({ sub, role, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
  return ['mks', body, createHmac('sha256', ADMIN).update(body).digest('base64url')].join('.');
}

/** Opens /api/events; `closed` resolves when the server ends the stream. */
export async function openSse(base, headers) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers, signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  let open = true;
  const closed = (async () => {
    try {
      for (;;) if ((await reader.read()).done) break;
    } catch {
      /* aborted */
    }
    open = false;
  })();
  return { closed, isOpen: () => open, abort: () => ac.abort() };
}
const within = (p, ms) => Promise.race([p.then(() => true), wait(ms).then(() => false)]);

/** Raw request (no fetch normalisation), body sent chunked. */
function raw(base, method, path, headers, chunks) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path, headers: { 'transfer-encoding': 'chunked', ...headers } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(data);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode, type: res.headers['content-type'] ?? '', body, text: data });
      });
    });
    req.on('error', reject);
    for (const c of chunks) req.write(c);
    req.end();
  });
}

describe('MCP QA round 3', () => {
  let api;
  let ws;
  let envId;
  const principal = (p, body) =>
    json(`${api.base}/api/auth/principals/${encodeURIComponent(p)}`, { method: 'PUT', headers: admin, body: JSON.stringify(body) });
  const status = async (secret) => (await json(`${api.base}/api/auth/status`, { headers: as(secret) })).body.effectiveRole;
  async function token(scopes, headers = admin) {
    const t = await json(`${api.base}/api/auth/tokens`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'r3', scopes, workspaceId: ws })
    });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    return t.body;
  }
  async function issuedKey(role) {
    const k = await json(`${api.base}/api/auth/keys`, { method: 'POST', headers: admin, body: JSON.stringify({ name: `k-${role}`, role }) });
    assert.equal(k.status, 201, JSON.stringify(k.body));
    return { id: k.body.key.id, secret: k.body.secret };
  }

  before(async () => {
    api = await startApi({ port: 4298, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_TOKEN_WRITE_LIMIT: '1000' } });
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    ws = list.body.workspaces[0].id;
    const env = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'R3', port: 4398, workspaceId: ws })
    });
    assert.equal(env.status, 201, JSON.stringify(env.body));
    envId = env.body.id;
  });
  after(async () => {
    await api?.stop();
  });

  it('N5: after the first seed a claim never raises the role; it may lower it; the admin API raises', async () => {
    const sub = `vic-${randomUUID()}`;
    assert.equal(await status(session(sub, 'viewer')), 'viewer');
    // no admin ever set a role: an admin claim still stays viewer
    assert.equal(await status(session(sub, 'admin')), 'viewer');
    assert.equal((await json(`${api.base}/api/auth/keys`, { headers: as(session(sub, 'admin')) })).status, 403);
    const create = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: as(session(sub, 'editor')),
      body: JSON.stringify({ name: 'nope', workspaceId: ws })
    });
    assert.equal(create.status, 403);
    // a lower claim lowers the stored role; a later higher claim stays capped
    const sub2 = `ed-${randomUUID()}`;
    assert.equal(await status(session(sub2, 'editor')), 'editor');
    assert.equal(await status(session(sub2, 'viewer')), 'viewer');
    assert.equal(await status(session(sub2, 'editor')), 'viewer');
    // only the admin API raises it
    assert.equal((await principal(`session:${sub2}`, { role: 'editor' })).status, 200);
    assert.equal(await status(session(sub2, 'editor')), 'editor');
    assert.equal(await status(session(sub2, 'admin')), 'editor');
  });

  it('R3-1: disabling a session principal closes its open SSE streams within 2 s', async () => {
    const sub = `sse-${randomUUID()}`;
    const s = await openSse(api.base, as(session(sub, 'editor', -5)));
    const other = await openSse(api.base, as(session(`calm-${randomUUID()}`, 'editor')));
    await wait(100);
    const t0 = Date.now();
    assert.equal((await principal(`session:${sub}`, { disabled: true })).status, 200);
    assert.equal(await within(s.closed, 2000), true, 'stream closed');
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(other.isOpen(), true, 'an unrelated stream stays open');
    other.abort();
  });

  it('R3-1: revoking a token, or disabling / revoking its creator key, closes their streams within 2 s', async () => {
    const t = await token(['read']);
    const s = await openSse(api.base, as(t.secret));
    await wait(100);
    assert.equal((await json(`${api.base}/api/auth/tokens/${t.token.id}`, { method: 'DELETE', headers: admin })).status, 204);
    assert.equal(await within(s.closed, 2000), true, 'revoked token stream closed');

    // creator cascade: revoking a key closes the key's stream and its tokens' streams
    const k = await issuedKey('editor');
    const kt = await token(['read'], as(k.secret));
    const ks = await openSse(api.base, as(k.secret));
    const kts = await openSse(api.base, as(kt.secret));
    await wait(100);
    assert.equal((await json(`${api.base}/api/auth/keys/${k.id}`, { method: 'DELETE', headers: admin })).status, 204);
    assert.equal(await within(Promise.all([ks.closed, kts.closed]), 2000), true, 'key and its token streams closed');

    // disabling a key principal closes its stream and its tokens' streams
    const d = await issuedKey('editor');
    const dt = await token(['read'], as(d.secret));
    const ds = await openSse(api.base, as(d.secret));
    const dts = await openSse(api.base, as(dt.secret));
    await wait(100);
    assert.equal((await principal(`key:${d.id}`, { disabled: true })).status, 200);
    assert.equal(await within(Promise.all([ds.closed, dts.closed]), 2000), true, 'disabled key streams closed');
  });

  it('R3-2: verify secret-header value matchers need write; presence-only is allowed; [REDACTED] is 400', async () => {
    const start = await json(`${api.base}/api/environments/${envId}/start`, { method: 'POST', headers: admin });
    assert.ok([200, 201].includes(start.status), JSON.stringify(start.body));
    const sent = ['Bearer', randomBytes(12).toString('hex')].join(' ');
    await (await fetch(`${api.base}/m/${envId}/r3-probe`, { headers: { authorization: sent, 'x-trace': 't1' } })).arrayBuffer();
    await wait(100);
    const verify = (headers, body) =>
      json(`${api.base}/api/environments/${envId}/verify`, { method: 'POST', headers, body: JSON.stringify({ path: '/r3-probe', ...body }) });

    const rt = await token(['read', 'traffic']);
    const denied = await verify(as(rt.secret), { headers: { Authorization: sent } });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(denied.body.reason, 'forbidden_scope');
    assert.deepEqual(denied.body.missing, ['write']);
    const guess = randomBytes(6).toString('hex');
    for (const name of ['cookie', 'x-api-key', 'x-session-token']) {
      assert.equal((await verify(as(rt.secret), { headers: { [name]: guess } })).status, 403, name);
    }
    const present = await verify(as(rt.secret), { headers: { authorization: true, cookie: false }, count: { atLeast: 1 } });
    assert.equal(present.status, 200, JSON.stringify(present.body));
    assert.equal(present.body.ok, true);
    const plain = await verify(as(rt.secret), { headers: { 'x-trace': 't1' } });
    assert.equal(plain.status, 200);
    assert.equal(plain.body.ok, true);

    for (const lit of ['[REDACTED]', '[redacted]', ' [Redacted] ']) {
      const r = await verify(as(rt.secret), { headers: { 'x-trace': lit } });
      assert.equal(r.status, 400, lit);
      assert.equal(r.body.reason, 'redacted_literal_not_allowed');
      const a = await verify(admin, { headers: { authorization: lit } });
      assert.equal(a.status, 400, lit);
      assert.equal(a.body.reason, 'redacted_literal_not_allowed');
    }

    const wt = await token(['read', 'write', 'traffic']);
    const hit = await verify(as(wt.secret), { headers: { authorization: sent }, count: { exactly: 1 } });
    assert.equal(hit.status, 200, JSON.stringify(hit.body));
    assert.equal(hit.body.ok, true);
    // sessions and keys: editor and up; a viewer session is 403
    const viewer = session(`view-${randomUUID()}`, 'viewer');
    assert.equal((await verify(as(viewer), { headers: { authorization: sent } })).status, 403);
    assert.equal((await verify(as(viewer), { headers: { authorization: true } })).status, 200);
  });

  it('R3-6: the journal page clamps limit above 200 to 200 and pages the rest', async () => {
    for (let i = 0; i < 205; i++) await (await fetch(`${api.base}/m/${envId}/miss-${i}`)).arrayBuffer();
    await wait(100);
    const first = await json(`${api.base}/api/environments/${envId}/requests?unmatched=1&limit=500`, { headers: admin });
    assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 300));
    assert.equal(first.body.requests.length, 200);
    assert.ok(first.body.nextCursor);
    const next = await json(
      `${api.base}/api/environments/${envId}/requests?unmatched=1&limit=500&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      { headers: admin }
    );
    assert.equal(next.status, 200);
    assert.ok(next.body.requests.length >= 5);
    await json(`${api.base}/api/environments/${envId}/stop`, { method: 'POST', headers: admin });
  });

  it('R3-3: workspace and organization create without a name is 400 validation_failed', async () => {
    const orgs = await json(`${api.base}/api/organizations`, { headers: admin });
    const orgId = orgs.body.organizations[0].id;
    for (const body of [{}, { name: '' }, { name: '   ' }, { name: 42 }]) {
      const o = await json(`${api.base}/api/organizations`, { method: 'POST', headers: admin, body: JSON.stringify(body) });
      assert.equal(o.status, 400, JSON.stringify(o.body));
      assert.equal(o.body.reason, 'validation_failed');
      const w = await json(`${api.base}/api/workspaces`, { method: 'POST', headers: admin, body: JSON.stringify({ ...body, organizationId: orgId }) });
      assert.equal(w.status, 400, JSON.stringify(w.body));
      assert.equal(w.body.reason, 'validation_failed');
      assert.equal(JSON.stringify([o.body, w.body]).includes('toLowerCase'), false);
    }
    const noOrg = await json(`${api.base}/api/workspaces`, { method: 'POST', headers: admin, body: JSON.stringify({ name: 'x', organizationId: 'nope' }) });
    assert.equal(noOrg.status, 400);
    assert.equal(noOrg.body.reason, 'validation_failed');
  });

  it('R3-4: a chunked or malformed body with no or a bad credential is a JSON 401', async () => {
    const path = `/api/environments/${envId}`;
    const bogus = `mkt_${randomBytes(9).toString('hex')}`;
    for (const headers of [{}, { authorization: `Bearer ${bogus}` }]) {
      for (const [method, type, chunks] of [
        ['DELETE', undefined, ['{"a":', '1}']],
        ['DELETE', 'application/json', ['{"broken"']],
        ['POST', 'application/json', ['{not json']],
        ['PUT', 'application/json', ['x'.repeat(10)]]
      ]) {
        const r = await raw(api.base, method, method === 'POST' ? '/api/environments' : path, { ...headers, ...(type ? { 'content-type': type } : {}) }, chunks);
        assert.equal(r.status, 401, `${method} ${type} ${JSON.stringify(headers).length}: ${r.text}`);
        assert.match(r.type, /application\/json/);
        assert.equal(r.body?.reason, 'unauthorized');
      }
    }
    // with valid credentials the body is still parsed (malformed JSON stays a 400)
    const ok = await raw(api.base, 'POST', '/api/environments', { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, ['{not json']);
    assert.equal(ok.status, 400);
    assert.ok(ok.body?.requestId);
  });
});
