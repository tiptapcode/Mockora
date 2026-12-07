#!/usr/bin/env node
/**
 * H-7 over HTTP (desktop / file mode): RECORD body hashes are HMACs with a
 * per-org key; the generated master survives a restart, so replay still hits.
 */
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const PORT = 4247;
const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const apiEnv = { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY, MOCKORA_CASSETTE_HASH_KEY: undefined };
const BODY = '{"pin":"1234","amount":5}';

describe('H-7: per-org HMAC body hashes', () => {
  let api;
  let upstream;
  let upstreamUrl;
  const envs = {};

  before(async () => {
    upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
    api = await startApi({ port: PORT, env: apiEnv });
  });
  after(async () => {
    await api?.stop();
    await new Promise((r) => upstream.close(r));
  });

  async function recordEnv(label, workspaceId, port) {
    const created = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: label, workspaceId, hostname: '127.0.0.1', port })
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const put = await json(`${api.base}/api/environments/${created.body.id}`, {
      method: 'PUT',
      headers: { ...auth, 'If-Match': `"${created.body.version}"` },
      body: JSON.stringify({ trafficMode: 'record', cassetteTargetBaseUrl: upstreamUrl })
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const start = await json(`${api.base}/api/environments/${created.body.id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(start.status, 200);
    const res = await fetch(`http://127.0.0.1:${port}/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: BODY
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    const cas = await json(`${api.base}/api/environments/${created.body.id}/cassette`, { headers: auth });
    return { id: created.body.id, port, hash: cas.body.cassette.interactions[0].request.body_hash };
  }

  it('same body: equal hash within an org, different across orgs, never plain SHA-256', async () => {
    const list = await json(`${api.base}/api/environments`, { headers: auth });
    const wsA = list.body.workspaces[0];
    const org = await json(`${api.base}/api/organizations`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Other Org' })
    });
    assert.equal(org.status, 201);
    const wsB = await json(`${api.base}/api/workspaces`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ organizationId: org.body.id, name: 'Other WS' })
    });
    assert.equal(wsB.status, 201, JSON.stringify(wsB.body));
    envs.a1 = await recordEnv('a1', wsA.id, 4491);
    envs.a2 = await recordEnv('a2', wsA.id, 4492);
    envs.b1 = await recordEnv('b1', wsB.body.id, 4493);
    assert.match(envs.a1.hash, /^hmac-sha256:[0-9a-f]{64}$/);
    assert.equal(envs.a1.hash, envs.a2.hash, 'same org, same key');
    assert.notEqual(envs.a1.hash, envs.b1.hash, 'different org, different key');
    const secret = path.join(api.dataDir, 'secrets', 'cassette-hash.key');
    assert.equal(statSync(secret).mode & 0o777, 0o600, 'generated master is 0600');
  });

  it('the generated master survives a restart: replay of the recorded POST still hits', async () => {
    await api.stop({ keepData: true });
    api = await startApi({ port: PORT, env: apiEnv, dataDir: api.dataDir });
    const cur = await json(`${api.base}/api/environments/${envs.a1.id}`, { headers: auth });
    const put = await json(`${api.base}/api/environments/${envs.a1.id}`, {
      method: 'PUT',
      headers: { ...auth, 'If-Match': cur.headers.get('etag') },
      body: JSON.stringify({ trafficMode: 'replay' })
    });
    assert.equal(put.status, 200);
    await json(`${api.base}/api/environments/${envs.a1.id}/start`, { method: 'POST', headers: auth });
    const res = await fetch(`http://127.0.0.1:${envs.a1.port}/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: BODY
    });
    assert.equal(res.headers.get('x-mockora-cassette'), 'hit');
    await res.arrayBuffer();
    await json(`${api.base}/api/environments/${envs.a1.id}/stop`, { method: 'POST', headers: auth });
  });
});
