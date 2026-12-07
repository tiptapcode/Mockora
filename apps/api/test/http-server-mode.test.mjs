#!/usr/bin/env node
/**
 * Server-mode HTTP suite (file storage, MOCKORA_MODE unset): API-1 scope
 * checks, A4 env tokens and egress on /m/:envId.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { json, postJson, startApi, testAdminKey } from './helpers.mjs';

const PORT = 4197;
const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

describe('API HTTP suite (server mode)', () => {
  let api;
  let base;
  let envA;
  let envB;
  let wsA;
  let scopedKey;

  before(async () => {
    api = await startApi({
      port: PORT,
      env: { MOCKORA_MODE: undefined, MOCKORA_ADMIN_API_KEY: KEY, MOCKORA_BIND_HOST: '127.0.0.1' }
    });
    base = api.base;
    const list = await json(`${base}/api/environments`, { headers: auth });
    const orgId = list.body.organizations[0].id;
    wsA = list.body.workspaces[0].id;
    const wsB = (
      await postJson(`${base}/api/workspaces`, auth, { organizationId: orgId, name: 'Other WS' })
    ).body.id;
    envA = (
      await postJson(`${base}/api/environments`, auth, { name: 'A', workspaceId: wsA, port: 4421, hostname: '127.0.0.1' })
    ).body;
    envB = (
      await postJson(`${base}/api/environments`, auth, { name: 'B', workspaceId: wsB, port: 4422, hostname: '127.0.0.1' })
    ).body;
    const created = await postJson(`${base}/api/auth/keys`, auth, { name: 'scoped', role: 'editor', workspaceId: wsA });
    assert.equal(created.status, 201);
    scopedKey = created.body.secret;
    assert.ok(scopedKey, `scoped key returned: ${JSON.stringify(created.body)}`);
  });

  after(async () => {
    await api?.stop();
  });

  it('X21/API-1: a key scoped to another workspace gets 403 on env sub-resources', async () => {
    const h = { Authorization: `Bearer ${scopedKey}`, 'content-type': 'application/json' };
    const checks = [
      ['GET', `/api/environments/${envB.id}/cassette`],
      ['PUT', `/api/environments/${envB.id}/cassette`],
      ['POST', `/api/environments/${envB.id}/cassette/reset-session`],
      ['GET', `/api/environments/${envB.id}/logs`],
      ['DELETE', `/api/environments/${envB.id}/logs`],
      ['GET', `/api/environments/${envB.id}/export/json`],
      ['GET', `/api/environments/${envB.id}/export/openapi`],
      ['POST', `/api/environments/${envB.id}/routes`],
      ['POST', `/api/environments/${envB.id}/start`],
      ['POST', `/api/environments/${envB.id}/stop`],
      ['POST', `/api/environments/${envB.id}/token/rotate`]
    ];
    for (const [method, url] of checks) {
      const r = await json(`${base}${url}`, {
        method,
        headers: h,
        body: method === 'GET' ? undefined : JSON.stringify({})
      });
      assert.equal(r.status, 403, `${method} ${url} -> ${r.status}`);
    }
    const own = await json(`${base}/api/environments/${envA.id}/logs`, { headers: h });
    assert.equal(own.status, 200);
  });

  it('API-1: gateway listing and SSE need auth and are scoped', async () => {
    let r = await json(`${base}/api/gateway/routes`);
    assert.equal(r.status, 401);
    r = await json(`${base}/api/gateway/routes`, {
      headers: { Authorization: `Bearer ${scopedKey}` }
    });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.routes.map((x) => x.environmentId),
      [envA.id]
    );
    const sse = await fetch(`${base}/api/events`);
    assert.equal(sse.status, 401);
    await sse.body?.cancel();
  });

  it('X37/X38: RECORD on /m needs the env token, then egress denies an empty allow-list', async () => {
    let r = await json(`${base}/api/environments/${envA.id}`, { headers: auth });
    const etag = r.headers.get('etag');
    r = await json(`${base}/api/environments/${envA.id}`, {
      method: 'PUT',
      headers: { ...auth, ...(etag ? { 'If-Match': etag } : {}) },
      body: JSON.stringify({
        trafficMode: 'record',
        cassetteTargetBaseUrl: 'http://127.0.0.1:9'
      })
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await json(`${base}/api/environments/${envA.id}/start`, { method: 'POST', headers: auth });
    assert.equal(r.status, 200);

    r = await json(`${base}/m/${envA.id}/v1/orders`);
    assert.equal(r.status, 401);

    r = await json(`${base}/api/environments/${envA.id}/token`, { headers: auth });
    assert.equal(r.body.configured, false);
    const rotated = await json(`${base}/api/environments/${envA.id}/token/rotate`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(rotated.status, 201);
    assert.match(rotated.body.token, /^mke_/);

    r = await json(`${base}/m/${envA.id}/v1/orders`, {
      headers: { 'X-Mockora-Env-Token': `mke_${Date.now().toString(36)}_wrong` }
    });
    assert.equal(r.status, 403);

    r = await json(`${base}/m/${envA.id}/v1/orders`, {
      headers: { 'X-Mockora-Env-Token': rotated.body.token }
    });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /allow-list/);

    // Allow-list the host: loopback is still blocked (private range)
    r = await json(`${base}/api/workspaces/${wsA}/egress`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ allowHosts: ['127.0.0.1'] })
    });
    assert.equal(r.status, 200);
    r = await json(`${base}/m/${envA.id}/v1/orders`, {
      headers: { 'X-Mockora-Env-Token': rotated.body.token }
    });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /private|metadata/);

    await json(`${base}/api/environments/${envA.id}/stop`, { method: 'POST', headers: auth });
  });
  it('UI P0-1: /api/events takes the key from Authorization only, never ?apiKey=', async () => {
    const inUrl = await fetch(`${base}/api/events?apiKey=${encodeURIComponent(KEY)}`);
    assert.equal(inUrl.status, 401, 'a key in the URL is ignored');
    await inUrl.body?.cancel();
    const ctrl = new AbortController();
    const viaHeader = await fetch(`${base}/api/events`, {
      headers: { Authorization: `Bearer ${KEY}` },
      signal: ctrl.signal
    });
    assert.equal(viaHeader.status, 200);
    assert.match(viaHeader.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = viaHeader.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /event: heartbeat/);
    ctrl.abort();
  });

  it('UI P0-2: auth status reports effectiveRole (null when anonymous and auth is on)', async () => {
    let r = await json(`${base}/api/auth/status`);
    assert.equal(r.body.role, null);
    assert.equal(r.body.effectiveRole, null);
    r = await json(`${base}/api/auth/status`, { headers: { Authorization: `Bearer ${KEY}` } });
    assert.equal(r.body.effectiveRole, 'admin');
    r = await json(`${base}/api/auth/status?apiKey=${encodeURIComponent(KEY)}`);
    assert.equal(r.body.effectiveRole, null, 'no key from the URL here either');
  });
});

describe('UI P0-2 with auth off', () => {
  let api;
  before(async () => {
    api = await startApi({
      port: 4248,
      env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: undefined, MOCKORA_AUTH_REQUIRED: undefined }
    });
  });
  after(async () => {
    await api?.stop();
  });
  it('anonymous callers are effectively admin only when nothing enforces auth', async () => {
    const r = await json(`${api.base}/api/auth/status`);
    assert.equal(r.body.authRequired, false);
    assert.equal(r.body.role, null);
    assert.equal(r.body.effectiveRole, 'admin');
    assert.equal(r.body.desktopMode, true);
    assert.equal(r.body.sharingEnabled, false);
  });
});
