#!/usr/bin/env node
/**
 * Multipod Redis authority: both pods serve the same env with global sequence
 * order; Redis unreachable → fail-closed 503.
 * Needs MOCKORA_TEST_DATABASE_URL and MOCKORA_TEST_REDIS_URL.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import {
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  createTestDatabase,
  json,
  startApi,
  wait,
  testAdminKey
} from './helpers.mjs';
import { gatedDescribe } from './gate.mjs';

const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const skip =
  (!TEST_DATABASE_URL || !TEST_REDIS_URL) &&
  'MOCKORA_TEST_DATABASE_URL / MOCKORA_TEST_REDIS_URL not set (run npm run test:integration)';

async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await wait(100);
  }
  return last;
}

gatedDescribe('Redis authority: multipod sequence + fail-closed', skip, () => {
  let db;
  let a;
  let b;
  const channel = `mockora:auth-test:${Date.now().toString(36)}`;

  before(async () => {
    db = await createTestDatabase('mockora_redis_auth');
    const common = {
      DATABASE_URL: db.url,
      REDIS_URL: TEST_REDIS_URL,
      MOCKORA_REDIS_CHANNEL: channel,
      MOCKORA_REDIS_AUTHORITY: '1',
      MOCKORA_ADMIN_API_KEY: KEY,
      MOCKORA_BIND_HOST: '127.0.0.1',
      MOCKORA_POD_HOST: '127.0.0.1',
      MOCKORA_TAKEOVER_INTERVAL_MS: '500'
    };
    a = await startApi({ port: 4261, env: { ...common, POD_NAME: 'auth-pod-a' } });
    b = await startApi({ port: 4262, env: { ...common, POD_NAME: 'auth-pod-b' } });
  });

  after(async () => {
    await a?.stop();
    await b?.stop();
    await db?.drop();
  });

  it('both pods start the same env and interleaved GETs preserve global sequence order', async () => {
    const list = await json(`${a.base}/api/environments`, { headers: auth });
    const ws = list.body.workspaces[0].id;
    const created = await json(`${a.base}/api/environments`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        name: 'redis-auth-seq',
        workspaceId: ws,
        hostname: '127.0.0.1',
        port: 4491
      })
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;

    const route = await json(`${a.base}/api/environments/${id}/routes`, {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${created.body.version}"` },
      body: JSON.stringify({
        method: 'GET',
        path: '/tick',
        responseMode: 'sequential',
        sequenceEnd: '404',
        responses: [
          { name: 'one', statusCode: 200, body: 'one', enabled: true, rules: [] },
          { name: 'two', statusCode: 200, body: 'two', enabled: true, rules: [] },
          { name: 'three', statusCode: 200, body: 'three', enabled: true, rules: [] },
          { name: 'four', statusCode: 200, body: 'four', enabled: true, rules: [] }
        ]
      })
    });
    assert.equal(route.status, 201, JSON.stringify(route.body));

    const tok = await json(`${a.base}/api/environments/${id}/token/rotate`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(tok.status, 201);
    const token = tok.body.token;

    const startA = await json(`${a.base}/api/environments/${id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(startA.status, 200, JSON.stringify(startA.body));

    // Second pod also starts (shared authority — no 409 LeaseHeld). Port may
    // remap on localhost when 4491 is already taken by A.
    const startB = await until(async () => {
      const r = await json(`${b.base}/api/environments/${id}/start`, {
        method: 'POST',
        headers: auth
      });
      return r.status === 200 ? r : null;
    }, 10000);
    assert.ok(startB, `B could not start shared env: ${JSON.stringify(startB)}`);

    const hit = async (base) => {
      const r = await fetch(`${base}/m/${id}/tick`, {
        headers: { 'X-Mockora-Env-Token': token }
      });
      return { status: r.status, body: await r.text() };
    };

    const bodies = [];
    for (const base of [a.base, b.base, a.base, b.base]) {
      const r = await hit(base);
      assert.equal(r.status, 200, r.body);
      bodies.push(r.body);
    }
    assert.deepEqual(bodies, ['one', 'two', 'three', 'four']);

    const exhausted = await hit(a.base);
    assert.equal(exhausted.status, 404);
    assert.match(exhausted.body, /sequence_exhausted|Sequence exhausted/);
  });
});

// Fail-closed Redis partition chaos lives in
// src/state/redis-runtime-authority.test.ts (API boot still needs Redis for
// the cache bus / leases; a wholly-dead REDIS_URL never reaches /api/health).