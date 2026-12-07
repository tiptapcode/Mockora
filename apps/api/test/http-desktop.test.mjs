#!/usr/bin/env node
/**
 * X40 / D-2: in desktop mode the API, the /m gateway and every per-env mock
 * listener are loopback-only unless MOCKORA_DESKTOP_ALLOW_LAN=1.
 */
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}
function canConnect(host, port) {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1500, () => done(false));
  });
}

async function startEnv(api, port) {
  const created = await json(`${api.base}/api/environments`, {
    method: 'POST',
    headers: auth,
    // no hostname: the stored default is 0.0.0.0
    body: JSON.stringify({ name: `Desktop ${port}`, port })
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.hostname, '0.0.0.0');
  const started = await json(`${api.base}/api/environments/${created.body.id}/start`, {
    method: 'POST',
    headers: auth
  });
  assert.equal(started.status, 200);
  return { env: created.body, status: started.body };
}

describe('X40: desktop mode binds loopback only', () => {
  let api;
  before(async () => {
    api = await startApi({
      port: 4233,
      env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY, MOCKORA_BIND_HOST: undefined, MOCKORA_DESKTOP_ALLOW_LAN: undefined }
    });
  });
  after(async () => {
    await api?.stop();
  });

  it('per-env mock port and API listen on 127.0.0.1, not on the LAN address', async () => {
    const { env, status } = await startEnv(api, 4471);
    assert.equal(status.bindHost, '127.0.0.1');
    assert.equal(await canConnect('127.0.0.1', 4471), true);
    const r = await json(`${api.base}/m/${env.id}/anything`);
    assert.notEqual(r.status, 502, 'gateway reaches the loopback mock');
    const lan = lanAddress();
    if (lan) {
      assert.equal(await canConnect(lan, 4471), false, `mock reachable on ${lan}`);
      assert.equal(await canConnect(lan, 4233), false, `API reachable on ${lan}`);
    }
  });
});

describe('X40: MOCKORA_DESKTOP_ALLOW_LAN=1 is the explicit opt-in', () => {
  let api;
  before(async () => {
    api = await startApi({
      port: 4234,
      env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY, MOCKORA_DESKTOP_ALLOW_LAN: '1' }
    });
  });
  after(async () => {
    await api?.stop();
  });

  it('honours the configured 0.0.0.0 only when opted in', async () => {
    const { status } = await startEnv(api, 4472);
    assert.equal(status.bindHost, '0.0.0.0');
  });
});
