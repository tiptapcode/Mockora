#!/usr/bin/env node
/**
 * MCP spec M3 / M4 / M6 / S-5 / S-7 (API side): personal API tokens with
 * scopes and expiry, scope enforcement (forbidden_scope), the per-token
 * write limit, the MCP audit log and the desktop local token file.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { statSync, readFileSync, writeFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey, wait } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...extra });

describe('MCP API tokens (server mode)', () => {
  let api;
  let ws;
  let otherWs;
  let envId;

  async function token(scopes, opts = {}) {
    const res = await json(`${api.base}/api/auth/tokens`, {
      method: 'POST',
      headers: opts.headers ?? admin,
      body: JSON.stringify({ name: opts.name ?? 'mcp', scopes, workspaceId: opts.workspaceId ?? ws, ...opts.body })
    });
    return res;
  }
  async function envVersion(id, headers = admin) {
    const r = await json(`${api.base}/api/environments/${id}`, { headers });
    return r.body.environment.version;
  }

  before(async () => {
    api = await startApi({ port: 4291, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_TOKEN_WRITE_LIMIT: '60' } });
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    ws = list.body.workspaces[0].id;
    const other = await json(`${api.base}/api/workspaces`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'Other', organizationId: list.body.workspaces[0].organizationId })
    });
    assert.equal(other.status, 201, JSON.stringify(other.body));
    otherWs = other.body.id;
    const env = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'Tokens', port: 4391, workspaceId: ws })
    });
    envId = env.body.id;
  });
  after(async () => {
    await api?.stop();
  });

  it('health reports the API contract version', async () => {
    const h = await json(`${api.base}/api/health`);
    assert.match(h.body.apiVersion, /^1\.\d+\.\d+$/);
    assert.equal(h.body.runtime, 'server');
  });

  it('creates a token once; only the prefix is listed; status shows scopes', async () => {
    const res = await token(['read']);
    assert.equal(res.status, 201);
    assert.match(res.body.secret, /^mkt_/);
    assert.deepEqual(res.body.token.scopes, ['read']);
    assert.equal(res.body.token.workspaceId, ws);
    assert.ok(Date.parse(res.body.token.expiresAt) > Date.now());
    const list = await json(`${api.base}/api/auth/tokens`, { headers: admin });
    const listed = list.body.tokens.find((t) => t.id === res.body.token.id);
    assert.ok(listed);
    assert.equal(JSON.stringify(list.body).includes(res.body.secret), false);
    const status = await json(`${api.base}/api/auth/status`, { headers: as(res.body.secret) });
    assert.deepEqual(status.body.token.scopes, ['read']);
    assert.equal(JSON.stringify(status.body).includes(res.body.secret), false);
  });

  it('validates scopes, workspace and expiry', async () => {
    assert.equal((await token([])).status, 400);
    assert.equal((await token(['admin'])).status, 400);
    assert.equal((await token(['read'], { workspaceId: 'nope' })).status, 400);
    assert.equal((await token(['read'], { body: { expiresInDays: 400 } })).status, 400);
  });

  it('M-T9: a viewer cannot create a token beyond its role', async () => {
    const viewer = await json(`${api.base}/api/auth/keys`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'viewer', role: 'viewer' })
    });
    const v = as(viewer.body.secret);
    const denied = await token(['read', 'write'], { headers: v });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.reason, 'scope_exceeds_role');
    const ok = await token(['read', 'traffic'], { headers: v });
    assert.equal(ok.status, 201);
    // the token carries the viewer role: a write is refused by the role check too
    assert.equal(ok.body.token.role, 'viewer');
  });

  async function issuedKey(role) {
    const k = await json(`${api.base}/api/auth/keys`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: `k-${role}`, role })
    });
    assert.equal(k.status, 201, JSON.stringify(k.body));
    return { id: k.body.key.id, secret: k.body.secret };
  }
  async function addRoute(secret) {
    const v = await envVersion(envId);
    return json(`${api.base}/api/environments/${envId}/routes`, {
      method: 'POST',
      headers: as(secret, { 'if-match': `"${v}"` }),
      body: JSON.stringify({ method: 'get', endpoint: `r${Math.random().toString(36).slice(2, 8)}` })
    });
  }

  it('M-T9 / D3: dropping the creator role caps its tokens at once', async () => {
    const editor = await issuedKey('editor');
    const t = await token(['read', 'write'], { headers: as(editor.secret) });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.equal((await addRoute(t.body.secret)).status, 201);
    const patch = await json(`${api.base}/api/auth/keys/${editor.id}`, {
      method: 'PATCH',
      headers: admin,
      body: JSON.stringify({ role: 'viewer' })
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    const after = await addRoute(t.body.secret);
    assert.equal(after.status, 403);
    const status = await json(`${api.base}/api/auth/status`, { headers: as(t.body.secret) });
    assert.equal(status.status, 200);
    assert.equal(status.body.token.scopes.includes('write'), false);
  });

  it('D3: revoking or disabling the creator makes its tokens 401 at once', async () => {
    const a = await issuedKey('editor');
    const ta = await token(['read'], { headers: as(a.secret) });
    assert.equal(ta.status, 201);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(ta.body.secret) })).status, 200);
    const del = await json(`${api.base}/api/auth/keys/${a.id}`, { method: 'DELETE', headers: admin });
    assert.ok([200, 204].includes(del.status), String(del.status));
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(ta.body.secret) })).status, 401);

    const b = await issuedKey('editor');
    const tb = await token(['read'], { headers: as(b.secret) });
    const dis = await json(`${api.base}/api/auth/principals/${encodeURIComponent(`key:${b.id}`)}`, {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({ disabled: true })
    });
    assert.equal(dis.status, 200, JSON.stringify(dis.body));
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(tb.body.secret) })).status, 401);
  });

  /** A signed Studio session (the server signs with the admin key when no session secret is set). */
  function session(sub, role, iatOffset = 0) {
    const iat = Math.floor(Date.now() / 1000) + iatOffset;
    const body = Buffer.from(JSON.stringify({ sub, role, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
    const sig = createHmac('sha256', ADMIN).update(body).digest('base64url');
    return ['mks', body, sig].join('.');
  }
  const principal = (p, body) =>
    json(`${api.base}/api/auth/principals/${encodeURIComponent(p)}`, { method: 'PUT', headers: admin, body: JSON.stringify(body) });

  it('N5: an admin-set role wins over the session claim, on every later request', async () => {
    const sub = `alice-${randomUUID()}`;
    const s = session(sub, 'editor');
    let st = await json(`${api.base}/api/auth/status`, { headers: as(s) });
    assert.equal(st.body.effectiveRole, 'editor');
    assert.equal((await principal(`session:${sub}`, { role: 'viewer' })).status, 200);
    for (let i = 0; i < 3; i++) {
      st = await json(`${api.base}/api/auth/status`, { headers: as(s) });
      assert.equal(st.body.effectiveRole, 'viewer', `request ${i}`);
      const w = await json(`${api.base}/api/environments`, {
        method: 'POST',
        headers: as(s),
        body: JSON.stringify({ name: 'nope', workspaceId: ws })
      });
      assert.equal(w.status, 403);
    }
    // a claim never raises it; a new admin decision does
    st = await json(`${api.base}/api/auth/status`, { headers: as(session(sub, 'admin')) });
    assert.equal(st.body.effectiveRole, 'viewer');
    await principal(`session:${sub}`, { role: 'editor' });
    st = await json(`${api.base}/api/auth/status`, { headers: as(s) });
    assert.equal(st.body.effectiveRole, 'editor');
  });

  it('N6: disabling a principal rejects its key, its sessions and its tokens (401)', async () => {
    const k = await json(`${api.base}/api/auth/keys`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'n6', role: 'editor' })
    });
    const keyHeaders = as(k.body.secret);
    const t = await token(['read'], { headers: keyHeaders });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.equal((await json(`${api.base}/api/environments`, { headers: keyHeaders })).status, 200);
    assert.equal((await principal(`key:${k.body.key.id}`, { disabled: true })).status, 200);
    assert.equal((await json(`${api.base}/api/environments`, { headers: keyHeaders })).status, 401);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(t.body.secret) })).status, 401);
    await principal(`key:${k.body.key.id}`, { disabled: false });
    assert.equal((await json(`${api.base}/api/environments`, { headers: keyHeaders })).status, 200);

    const sub = `bob-${randomUUID()}`;
    const old = session(sub, 'editor', -5);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(old) })).status, 200);
    await principal(`session:${sub}`, { disabled: true });
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(old) })).status, 401);
    assert.equal((await json(`${api.base}/api/auth/status`, { headers: as(old) })).status, 401);
    // re-enabling does not bring revoked sessions back; a new login works
    await principal(`session:${sub}`, { disabled: false });
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(old) })).status, 401);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(session(sub, 'editor', 2)) })).status, 200);
  });

  it('D1: a presented bearer that fails verification is 401, even on public paths', async () => {
    const bogus = as(`mkt_${Math.random().toString(36).slice(2)}`);
    assert.equal((await json(`${api.base}/api/auth/status`, { headers: bogus })).status, 401);
    assert.equal((await json(`${api.base}/api/environments`, { headers: bogus })).status, 401);
  });

  it('D9: issued mkr_ keys cannot administer keys, principals or audit', async () => {
    const k = await issuedKey('admin');
    const audit = await json(`${api.base}/api/audit`, { headers: as(k.secret) });
    assert.equal(audit.status, 403);
    assert.equal(audit.body.reason, 'legacy_key_not_allowed');
    assert.equal((await json(`${api.base}/api/auth/keys`, { headers: as(k.secret) })).status, 403);
    assert.equal((await json(`${api.base}/api/audit`, { headers: admin })).status, 200);
  });

  it('D4: raw traffic reads are redacted for token callers', async () => {
    const start = await json(`${api.base}/api/environments/${envId}/start`, { method: 'POST', headers: admin });
    assert.ok([200, 201].includes(start.status), JSON.stringify(start.body));
    const cred = `c${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
    await (
      await fetch(`${api.base}/m/${envId}/d4-probe?api_key=${cred}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
        body: JSON.stringify({ password: cred, note: 'hello' })
      })
    ).arrayBuffer();
    await wait(100);
    const { body: t } = await token(['read', 'traffic']);
    for (const headers of [as(t.secret), admin]) {
      const logs = await json(`${api.base}/api/environments/${envId}/logs`, { headers });
      assert.equal(logs.status, 200);
      const probe = logs.body.logs.find((l) => String(l.path).includes('d4-probe'));
      assert.ok(probe, 'probe logged');
      assert.equal(JSON.stringify(logs.body).includes(cred), false, 'no credential in logs');
      const reqs = await json(`${api.base}/api/environments/${envId}/requests`, { headers });
      assert.equal(reqs.status, 200, JSON.stringify(reqs.body));
      assert.equal(JSON.stringify(reqs.body).includes(cred), false, 'no credential in journal');
      const cas = await json(`${api.base}/api/environments/${envId}/cassette`, { headers });
      assert.equal(cas.status, 200);
    }
    const { body: w } = await token(['read', 'write', 'traffic', 'destructive']);
    const put = await json(`${api.base}/api/environments/${envId}/cassette`, {
      method: 'PUT',
      headers: as(w.secret),
      body: JSON.stringify({
        cassette: {
          version: 1,
          interactions: [
            {
              id: 'i1',
              sequence: 1,
              state_required: 'start',
              state_next: 'start',
              recordedAt: new Date().toISOString(),
              request: { method: 'GET', path: '/x', headers: {}, body_hash: 'e3b0' },
              response: { status: 200, headers: { 'x-auth-token': ['[redacted]'] }, body: '', bodyEncoding: 'utf8' }
            }
          ]
        }
      })
    });
    assert.equal(put.status, 400, JSON.stringify(put.body));
    assert.equal(put.body.reason, 'redacted_value');
    await json(`${api.base}/api/environments/${envId}/stop`, { method: 'POST', headers: admin });
  });

  it('M-T29 / M-T1: missing scope is 403 forbidden_scope and nothing changes', async () => {
    const { body } = await token(['read']);
    const t = as(body.secret);
    const v = await envVersion(envId);
    const write = await json(`${api.base}/api/environments/${envId}/routes`, {
      method: 'POST',
      headers: as(body.secret, { 'if-match': `"${v}"` }),
      body: JSON.stringify({ method: 'get', endpoint: 'x' })
    });
    assert.equal(write.status, 403);
    assert.equal(write.body.reason, 'forbidden_scope');
    assert.deepEqual(write.body.missing, ['write']);
    for (const [method, p] of [
      ['POST', 'verify'],
      ['GET', 'requests?unmatched=true'],
      ['GET', 'scenarios']
    ]) {
      const r = await json(`${api.base}/api/environments/${envId}/${p}`, {
        method,
        headers: t,
        body: method === 'POST' ? '{}' : undefined
      });
      assert.equal(r.status, 403, p);
      assert.equal(r.body.reason, 'forbidden_scope');
      assert.equal('requests' in r.body || 'scenarios' in r.body, false);
    }
    const del = await json(`${api.base}/api/environments/${envId}`, { method: 'DELETE', headers: { ...t, 'If-Match': '*' } });
    assert.equal(del.status, 403);
    assert.equal(await envVersion(envId), v);
  });

  it('M-T31: write without destructive cannot reset or delete', async () => {
    const { body } = await token(['read', 'write']);
    const t = as(body.secret);
    for (const [method, p] of [
      ['POST', 'scenarios/reset'],
      ['DELETE', 'requests'],
      ['DELETE', 'cassette'],
      ['PUT', 'cassette']
    ]) {
      const r = await json(`${api.base}/api/environments/${envId}/${p}`, { method, headers: t, body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
      assert.equal(r.status, 403, p);
      assert.deepEqual(r.body.missing, ['destructive']);
    }
  });

  it('M4: traffic fields and folder removal need their scopes on PUT', async () => {
    const { body } = await token(['read', 'write']);
    const v = await envVersion(envId);
    const r = await json(`${api.base}/api/environments/${envId}`, {
      method: 'PUT',
      headers: as(body.secret, { 'if-match': `"${v}"` }),
      body: JSON.stringify({ trafficMode: 'replay' })
    });
    assert.equal(r.status, 403);
    assert.deepEqual(r.body.missing, ['traffic']);
    // a plain rename is fine
    const ok = await json(`${api.base}/api/environments/${envId}`, {
      method: 'PUT',
      headers: as(body.secret, { 'if-match': `"${v}"` }),
      body: JSON.stringify({ name: 'Renamed' })
    });
    assert.equal(ok.status, 200);
  });

  it('§4.5: tokens never read env tokens, manage tokens, egress or audit', async () => {
    const { body } = await token(['read', 'write', 'traffic', 'destructive']);
    const t = as(body.secret);
    for (const [method, p] of [
      ['GET', `/api/environments/${envId}/token`],
      ['GET', '/api/auth/tokens'],
      ['POST', '/api/auth/tokens'],
      ['GET', '/api/auth/keys'],
      ['PUT', `/api/workspaces/${ws}/egress`],
      ['GET', '/api/audit']
    ]) {
      const r = await json(`${api.base}${p}`, { method, headers: t, body: method === 'GET' ? undefined : '{}' });
      assert.equal(r.status, 403, p);
      assert.equal(r.body.reason, 'forbidden_scope');
    }
  });

  it('M-T5 / M-T6: a cassette target off the allow-list or private is egress_denied on save', async () => {
    const { body } = await token(['read', 'write', 'traffic']);
    for (const target of ['https://not-allowed.example.com', 'http://169.254.169.254', 'http://10.0.0.5:8080', 'ftp://x.example']) {
      const v = await envVersion(envId);
      const r = await json(`${api.base}/api/environments/${envId}`, {
        method: 'PUT',
        headers: as(body.secret, { 'if-match': `"${v}"` }),
        body: JSON.stringify({ cassetteTargetBaseUrl: target })
      });
      assert.ok(r.status === 403 || r.status === 400, `${target}: ${r.status}`);
      if (r.status === 403) assert.equal(r.body.reason, 'egress_denied', target);
      assert.equal(await envVersion(envId), v, 'nothing saved');
    }
  });

  it('M5: DELETE environment with a stale If-Match is 412 and deletes nothing', async () => {
    const env = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'Doomed', port: 4392, workspaceId: ws })
    });
    const id = env.body.id;
    const stale = await json(`${api.base}/api/environments/${id}`, {
      method: 'DELETE',
      headers: { ...admin, 'if-match': `"${env.body.version + 5}"` }
    });
    assert.equal(stale.status, 412);
    assert.equal(stale.body.version, env.body.version);
    const ok = await json(`${api.base}/api/environments/${id}`, {
      method: 'DELETE',
      headers: { ...admin, 'if-match': `"${env.body.version}"` }
    });
    assert.equal(ok.status, 204);
  });

  it('M-T7: a token from another workspace gets 403', async () => {
    const { body } = await token(['read'], { workspaceId: otherWs });
    const r = await json(`${api.base}/api/environments/${envId}`, { headers: as(body.secret) });
    assert.equal(r.status, 403);
  });

  it('M-T8: revoked and expired tokens get 401', async () => {
    const a = await token(['read']);
    const del = await json(`${api.base}/api/auth/tokens/${a.body.token.id}`, { method: 'DELETE', headers: admin });
    assert.equal(del.status, 204);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(a.body.secret) })).status, 401);
    const b = await token(['read'], { body: { expiresInDays: 1 / 86_400 } }); // ~1 s
    assert.equal(b.status, 201);
    await wait(1300);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(b.body.secret) })).status, 401);
  });

  it('M-T16 / M-T17: every write is audited; the 61st write in a minute is 429', async () => {
    const { body } = await token(['read', 'write'], { name: 'ratelimit' });
    const statuses = [];
    for (let i = 0; i < 61; i++) {
      const r = await json(`${api.base}/api/environments/${envId}/stop`, {
        method: 'POST',
        headers: as(body.secret, { 'x-mockora-tool': 'stop_mock' })
      });
      statuses.push(r.status);
      if (i === 60) {
        assert.equal(r.status, 429);
        assert.equal(r.body.reason, 'rate_limited');
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
      }
    }
    assert.ok(statuses.slice(0, 60).every((s) => s === 200), statuses.join(','));
    await wait(100);
    const audit = await json(`${api.base}/api/audit?limit=500`, { headers: admin });
    const rows = audit.body.entries.filter((e) => e.tokenId === body.token.id);
    assert.equal(rows.length, 61);
    assert.equal(rows[0].tool, 'stop_mock');
    assert.equal(rows[0].environmentId, envId);
    assert.equal(rows[0].result, 'denied');
    assert.ok(rows.slice(1).every((r) => r.result === 'ok' && r.status === 200));
    assert.match(rows[0].actor, /^key:/);
    // S-6: the audit never holds the secret
    assert.equal(JSON.stringify(audit.body).includes(body.secret), false);
  });
});

describe('MCP desktop local token (M6)', () => {
  let api;
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mockora-desktop-token-'));
  const file = path.join(dataDir, 'mcp-token.json');

  after(async () => {
    await api?.stop();
  });

  it('writes a 0600 token file that works without enabling auth', async () => {
    api = await startApi({ port: 4292, dataDir, env: { MOCKORA_MODE: 'desktop', MOCKORA_APP_VERSION: '9.9.0' } });
    const st = statSync(file);
    if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(doc.apiUrl, 'http://127.0.0.1:4292');
    assert.deepEqual(doc.scopes, ['read', 'write', 'traffic']);
    const health = await json(`${api.base}/api/health`);
    assert.equal(health.body.authRequired, false);
    assert.equal(health.body.runtime, 'desktop');
    const status = await json(`${api.base}/api/auth/status`, { headers: as(doc.token) });
    assert.deepEqual(status.body.token.scopes, ['read', 'write', 'traffic']);
    // no destructive by default (QA: assert unconditionally)
    const created = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Desk', port: 4392 })
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const del = await json(`${api.base}/api/environments/${created.body.id}`, {
      method: 'DELETE',
      headers: { ...as(doc.token), 'If-Match': '*' }
    });
    assert.equal(del.status, 403);
    assert.equal(del.body.reason, 'forbidden_scope');
  });

  it('M-T8 / D1: a stale or bogus bearer is 401 in desktop mode; no bearer keeps working', async () => {
    const bogus = as(`mkt_${Math.random().toString(36).slice(2)}`);
    const list = await json(`${api.base}/api/environments`, { headers: bogus });
    assert.equal(list.status, 401);
    const anon = await json(`${api.base}/api/environments`);
    assert.equal(anon.status, 200);
    const id = anon.body.environments[0].id;
    const del = await json(`${api.base}/api/environments/${id}`, { method: 'DELETE', headers: { ...bogus, 'If-Match': '*' } });
    assert.equal(del.status, 401);
    assert.equal((await json(`${api.base}/api/environments/${id}`)).status, 200);
  });

  it('D2: personal tokens are server-mode only (409 in desktop)', async () => {
    const res = await json(`${api.base}/api/auth/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', scopes: ['read'] })
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.reason, 'tokens_require_server_mode');
    const status = await json(`${api.base}/api/auth/status`);
    assert.equal(status.body.tokensEnabled, false);
    assert.equal(status.body.sharingEnabled, false);
    assert.equal(status.body.desktopMode, true);
  });

  it('D5: deleting an environment without If-Match is 428', async () => {
    const anon = await json(`${api.base}/api/environments`);
    const id = anon.body.environments[0].id;
    const del = await json(`${api.base}/api/environments/${id}`, { method: 'DELETE' });
    assert.equal(del.status, 428);
    assert.equal(del.body.reason, 'version_required');
  });

  it('reuses the token across restarts of the same install; rotates on a new install', async () => {
    const first = JSON.parse(readFileSync(file, 'utf8')).token;
    await api.stop({ keepData: true });
    api = await startApi({ port: 4292, dataDir, env: { MOCKORA_MODE: 'desktop', MOCKORA_APP_VERSION: '9.9.0' } });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, first);
    await api.stop({ keepData: true });
    api = await startApi({ port: 4292, dataDir, env: { MOCKORA_MODE: 'desktop', MOCKORA_APP_VERSION: '9.9.1' } });
    const rotated = JSON.parse(readFileSync(file, 'utf8')).token;
    assert.notEqual(rotated, first);
    // M-T8 / D1: the old token is rejected, not silently treated as anonymous
    assert.equal((await json(`${api.base}/api/auth/status`, { headers: as(first) })).status, 401);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(first) })).status, 401);
    assert.equal((await json(`${api.base}/api/environments`, { headers: as(rotated) })).status, 200);
  });

  it('never reuses a token file readable by others', async () => {
    if (process.platform === 'win32') return;
    const current = JSON.parse(readFileSync(file, 'utf8')).token;
    await api.stop({ keepData: true });
    chmodSync(file, 0o644);
    api = await startApi({ port: 4292, dataDir, env: { MOCKORA_MODE: 'desktop', MOCKORA_APP_VERSION: '9.9.1' } });
    assert.notEqual(JSON.parse(readFileSync(file, 'utf8')).token, current);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});

describe('desktop token scopes (L8)', () => {
  it('MOCKORA_DESKTOP_MCP_SCOPES can never grant destructive', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'mockora-desktop-l8-'));
    const api = await startApi({
      port: 4293,
      dataDir,
      env: { MOCKORA_MODE: 'desktop', MOCKORA_DESKTOP_MCP_SCOPES: 'read,destructive,write' }
    });
    try {
      const doc = JSON.parse(readFileSync(path.join(dataDir, 'mcp-token.json'), 'utf8'));
      assert.deepEqual(doc.scopes, ['read', 'write']);
    } finally {
      await api.stop();
    }
  });
});

describe('file mode without enforced auth (D1 / D2)', () => {
  let api;
  before(async () => {
    api = await startApi({ port: 4294, env: {} });
  });
  after(async () => {
    await api?.stop();
  });
  it('tokens cannot be created and a bogus bearer is 401', async () => {
    const res = await json(`${api.base}/api/auth/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', scopes: ['read'] })
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.reason, 'tokens_require_server_mode');
    const bogus = as(`mkt_${Math.random().toString(36).slice(2)}`);
    assert.equal((await json(`${api.base}/api/environments`, { headers: bogus })).status, 401);
    assert.equal((await json(`${api.base}/api/environments`)).status, 200);
    assert.equal((await json(`${api.base}/api/health`)).body.authRequired, false);
  });
});

describe('S-7 rate-limit boundary', () => {
  let api;
  before(async () => {
    api = await startApi({ port: 4295, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_TOKEN_WRITE_LIMIT: '3' } });
  });
  after(async () => {
    await api?.stop();
  });
  it('the Nth write passes, N+1 is 429, reads are not counted', async () => {
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    const ws = list.body.workspaces[0].id;
    const env = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'RL', port: 4395, workspaceId: ws })
    });
    const t = await json(`${api.base}/api/auth/tokens`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'rl', scopes: ['read', 'write'], workspaceId: ws })
    });
    const stop = () => json(`${api.base}/api/environments/${env.body.id}/stop`, { method: 'POST', headers: as(t.body.secret) });
    for (let i = 0; i < 5; i++) {
      assert.equal((await json(`${api.base}/api/environments`, { headers: as(t.body.secret) })).status, 200);
    }
    assert.equal((await stop()).status, 200);
    assert.equal((await stop()).status, 200);
    assert.equal((await stop()).status, 200);
    const over = await stop();
    assert.equal(over.status, 429);
    assert.equal(over.body.reason, 'rate_limited');
  });

  it('R3-2: verify and journal reads count against the same limiter', async () => {
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    const ws = list.body.workspaces[0].id;
    const envId = list.body.environments[0].id;
    const t = await json(`${api.base}/api/auth/tokens`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'rl2', scopes: ['read', 'traffic'], workspaceId: ws })
    });
    const h = as(t.body.secret);
    const reads = () => json(`${api.base}/api/environments/${envId}/requests?unmatched=1`, { headers: h });
    const verify = () =>
      json(`${api.base}/api/environments/${envId}/verify`, { method: 'POST', headers: h, body: JSON.stringify({ path: '/x' }) });
    assert.notEqual((await reads()).status, 429);
    assert.notEqual((await verify()).status, 429);
    assert.notEqual((await reads()).status, 429);
    const over = await verify();
    assert.equal(over.status, 429, JSON.stringify(over.body));
    assert.equal(over.body.reason, 'rate_limited');
    assert.equal((await reads()).status, 429);
    // plain reads are still not counted
    assert.equal((await json(`${api.base}/api/environments`, { headers: h })).status, 200);
  });
});
