#!/usr/bin/env node
/**
 * Cassette API over HTTP (desktop/file mode): record through a running env,
 * GET/PUT/DELETE/reset-session, durability across an API restart, replay offline.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, postJson, startApi, testAdminKey } from './helpers.mjs';

const PORT = 4196;
const ENV_PORT = 4451;
const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const apiEnv = { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY };

describe('Cassette API (file mode)', () => {
  let api;
  let upstream;
  let upstreamPort;
  let envId;
  let hits = 0;

  before(async () => {
    upstream = createServer((req, res) => {
      hits++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ path: req.url, n: hits }));
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamPort = upstream.address().port;
    api = await startApi({ port: PORT, env: apiEnv });
    const created = await postJson(`${api.base}/api/environments`, auth, { name: 'Cassette', port: ENV_PORT, hostname: '127.0.0.1' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    envId = created.body.id;
  });

  after(async () => {
    await api?.stop();
    await new Promise((r) => upstream.close(r));
  });

  async function putEnv(patch) {
    const cur = await json(`${api.base}/api/environments/${envId}`, { headers: auth });
    const etag = cur.headers.get('etag');
    return json(`${api.base}/api/environments/${envId}`, {
      method: 'PUT',
      headers: { ...auth, ...(etag ? { 'If-Match': etag } : {}) },
      body: JSON.stringify(patch)
    });
  }

  async function restartEnv() {
    await json(`${api.base}/api/environments/${envId}/stop`, { method: 'POST', headers: auth });
    const r = await json(`${api.base}/api/environments/${envId}/start`, { method: 'POST', headers: auth });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }

  it('API-2: invalid traffic settings are rejected', async () => {
    let r = await putEnv({ trafficMode: 'bogus' });
    assert.equal(r.status, 400);
    r = await putEnv({ cassetteMatchMode: 'sometimes' });
    assert.equal(r.status, 400);
  });

  it('X25 / X18: recorded entries are durable across an API restart', async () => {
    let r = await putEnv({
      trafficMode: 'record',
      cassetteTargetBaseUrl: `  http://127.0.0.1:${upstreamPort}  `
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.environment.cassetteTargetBaseUrl, `http://127.0.0.1:${upstreamPort}`);
    await restartEnv();
    for (const p of ['/v1/a', '/v1/b', '/v1/a']) {
      const res = await fetch(`http://127.0.0.1:${ENV_PORT}${p}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-mockora-cassette'), 'recorded');
      await res.arrayBuffer();
    }
    r = await json(`${api.base}/api/environments/${envId}/cassette`, { headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.body.stats.entries, 3);
    assert.equal(r.body.trafficMode, 'record');
    assert.ok(r.body.limits.maxEntries > 0);

    const dataDir = api.dataDir;
    await api.stop({ keepData: true });
    api = await startApi({ port: PORT, env: apiEnv, dataDir });
    r = await json(`${api.base}/api/environments/${envId}/cassette`, { headers: auth });
    assert.equal(r.body.cassette.interactions.length, 3);
    assert.deepEqual(
      r.body.cassette.interactions.map((i) => i.request.path),
      ['/v1/a', '/v1/b', '/v1/a']
    );
  });

  it('X27 / X36 / X45: replay serves the recording offline, misses once exhausted; reset-session re-arms it', async () => {
    let r = await putEnv({ trafficMode: 'replay' });
    assert.equal(r.status, 200);
    await restartEnv();
    const before = hits;
    const first = await fetch(`http://127.0.0.1:${ENV_PORT}/v1/a`);
    assert.equal(first.headers.get('x-mockora-cassette'), 'hit');
    const epoch = first.headers.get('x-mockora-session');
    assert.ok(epoch);
    assert.equal((await first.json()).n, 1);
    const second = await fetch(`http://127.0.0.1:${ENV_PORT}/v1/a`);
    assert.equal((await second.json()).n, 3);
    const third = await fetch(`http://127.0.0.1:${ENV_PORT}/v1/a`);
    assert.equal(third.status, 404);
    assert.equal(third.headers.get('x-mockora-cassette'), 'miss');
    assert.deepEqual((await third.json()).failedChecks, ['occurrences_exhausted']);
    assert.equal(hits, before, 'replay never contacts upstream');

    r = await json(`${api.base}/api/environments/${envId}/cassette/reset-session`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(r.status, 200);
    assert.ok(r.body.session?.epoch);
    assert.notEqual(r.body.session.epoch, epoch);
    const again = await fetch(`http://127.0.0.1:${ENV_PORT}/v1/a`);
    assert.equal(again.status, 200);
    assert.equal(again.headers.get('x-mockora-session'), r.body.session.epoch);
    await again.arrayBuffer();
  });

  it('X22: malformed or invalid uploads are rejected and leave the cassette untouched', async () => {
    let r = await json(`${api.base}/api/environments/${envId}/cassette`, {
      method: 'PUT',
      headers: auth,
      body: '{"cassette": {"interactions": [ broken'
    });
    assert.equal(r.status, 400);
    r = await json(`${api.base}/api/environments/${envId}/cassette`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ cassette: { interactions: [{ sequence: 'x' }] } })
    });
    assert.equal(r.status, 400);
    r = await json(`${api.base}/api/environments/${envId}/cassette`, { headers: auth });
    assert.equal(r.body.stats.entries, 3);
  });

  it('X23: a valid upload replaces the cassette and resets the session', async () => {
    const cur = await json(`${api.base}/api/environments/${envId}/cassette`, { headers: auth });
    const one = cur.body.cassette.interactions.slice(1, 2);
    const r = await json(`${api.base}/api/environments/${envId}/cassette`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ cassette: { version: 1, interactions: one } })
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.stats.entries, 1);
    assert.notEqual(r.body.session?.epoch, cur.body.session?.epoch);
    const res = await fetch(`http://127.0.0.1:${ENV_PORT}/v1/b`);
    assert.equal(res.headers.get('x-mockora-cassette'), 'hit');
    await res.arrayBuffer();
  });

  it('DELETE clears the cassette (store and running server)', async () => {
    let r = await json(`${api.base}/api/environments/${envId}/cassette`, {
      method: 'DELETE',
      headers: auth
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.stats.entries, 0);
    const res = await fetch(`http://127.0.0.1:${ENV_PORT}/v1/b`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('x-mockora-cassette'), 'miss');
    await res.arrayBuffer();
    await json(`${api.base}/api/environments/${envId}/stop`, { method: 'POST', headers: auth });
  });
  it('X24 / P-8: deleting an environment deletes its cassette', async () => {
    const created = await postJson(`${api.base}/api/environments`, auth, { name: 'Doomed', port: ENV_PORT + 1, hostname: '127.0.0.1' });
    const id = created.body.id;
    const cassette = {
      version: 1,
      interactions: [
        {
          id: 'txn_00001',
          sequence: 1,
          state_required: '',
          state_next: 's1',
          recordedAt: new Date().toISOString(),
          request: { method: 'GET', path: '/gone', headers: {}, body_hash: '' },
          response: { status: 200, headers: {}, body: 'x', bodyEncoding: 'utf8' }
        }
      ]
    };
    let r = await json(`${api.base}/api/environments/${id}/cassette`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ cassette })
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const file = path.join(api.dataDir, 'cassettes', `${id}.jsonl`);
    assert.ok(existsSync(file), 'cassette file written');
    r = await json(`${api.base}/api/environments/${id}`, { method: 'DELETE', headers: { ...auth, 'If-Match': '*' } });
    assert.equal(r.status, 204);
    assert.equal(existsSync(file), false, 'cassette file removed');
    r = await json(`${api.base}/api/environments/${id}/cassette`, { headers: auth });
    assert.equal(r.status, 404);
  });
});
