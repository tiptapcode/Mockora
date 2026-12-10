#!/usr/bin/env node
/**
 * Multipod Redis authority: CRUD buckets + SSE resume across pods.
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

function parseSse(text) {
  const events = [];
  for (const block of text.split(/\n\n+/)) {
    if (!block.trim()) continue;
    const ev = { data: '', event: undefined, id: undefined };
    for (const line of block.split(/\n/)) {
      if (line.startsWith('id:')) ev.id = line.slice(3).trim();
      else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
      else if (line.startsWith('data:')) ev.data += (ev.data ? '\n' : '') + line.slice(5).trimStart();
    }
    events.push(ev);
  }
  return events;
}

gatedDescribe('Redis authority: multipod CRUD + SSE resume', skip, () => {
  let db;
  let a;
  let b;
  const channel = `mockora:crud-sse:${Date.now().toString(36)}`;

  before(async () => {
    db = await createTestDatabase('mockora_redis_crud_sse');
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
    a = await startApi({ port: 4271, env: { ...common, POD_NAME: 'crud-pod-a' } });
    b = await startApi({ port: 4272, env: { ...common, POD_NAME: 'crud-pod-b' } });
  });

  after(async () => {
    await a?.stop();
    await b?.stop();
    await db?.drop();
  });

  it('CRUD POST on A is visible on B; SSE resumes across pods with Last-Event-ID', async () => {
    const list = await json(`${a.base}/api/environments`, { headers: auth });
    const ws = list.body.workspaces[0].id;
    const created = await json(`${a.base}/api/environments`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        name: 'redis-crud-sse',
        workspaceId: ws,
        hostname: '127.0.0.1',
        port: 4495
      })
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;
    let version = created.body.version;

    const crudRoute = await json(`${a.base}/api/environments/${id}/routes`, {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${version}"` },
      body: JSON.stringify({
        method: 'GET',
        path: '/users',
        type: 'crud',
        responses: [
          {
            name: 'crud',
            statusCode: 200,
            body: '',
            enabled: true,
            rules: [],
            mode: 'crud',
            databucketId: 'users'
          }
        ]
      })
    });
    assert.equal(crudRoute.status, 201, JSON.stringify(crudRoute.body));
    version = crudRoute.body.version ?? version;

    const sseRoute = await json(`${a.base}/api/environments/${id}/routes`, {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${version}"` },
      body: JSON.stringify({
        method: 'GET',
        path: '/events',
        responses: [
          {
            name: 'sse',
            statusCode: 200,
            body: '',
            enabled: true,
            rules: [],
            mode: 'sse',
            isDefault: true,
            headers: [],
            sse: {
              source: 'events',
              afterLast: 'close',
              events: [
                { data: 'one', delayMs: 0 },
                { data: 'two', delayMs: 0 },
                { data: 'three', delayMs: 0 }
              ]
            }
          }
        ]
      })
    });
    assert.equal(sseRoute.status, 201, JSON.stringify(sseRoute.body));

    const tok = await json(`${a.base}/api/environments/${id}/token/rotate`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(tok.status, 201);
    const token = tok.body.token;
    const mockHeaders = { 'X-Mockora-Env-Token': token, 'content-type': 'application/json' };

    const startA = await json(`${a.base}/api/environments/${id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(startA.status, 200, JSON.stringify(startA.body));

    const startB = await until(async () => {
      const r = await json(`${b.base}/api/environments/${id}/start`, {
        method: 'POST',
        headers: auth
      });
      return r.status === 200 ? r : null;
    }, 10000);
    assert.ok(startB, `B could not start shared env: ${JSON.stringify(startB)}`);

    const createdUser = await json(`${a.base}/m/${id}/users`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ name: 'Ada' })
    });
    assert.equal(createdUser.status, 201, JSON.stringify(createdUser.body));
    const userId = createdUser.body.id;

    const listedOnB = await json(`${b.base}/m/${id}/users`, { headers: mockHeaders });
    assert.equal(listedOnB.status, 200, JSON.stringify(listedOnB.body));
    assert.equal(listedOnB.body.length, 1);
    assert.equal(listedOnB.body[0].id, userId);
    assert.equal(listedOnB.body[0].name, 'Ada');

    // Partial SSE on A, resume remaining events on B
    const partial = await fetch(`${a.base}/m/${id}/events`, { headers: mockHeaders });
    assert.equal(partial.status, 200);
    const partialText = await partial.text();
    const partialEvents = parseSse(partialText).filter((e) => e.data);
    assert.ok(partialEvents.length >= 1, partialText);
    const lastId = partialEvents[0].id;
    assert.ok(lastId, 'expected synthesized event id');

    const resumed = await fetch(`${b.base}/m/${id}/events`, {
      headers: { ...mockHeaders, 'Last-Event-ID': lastId }
    });
    assert.equal(resumed.status, 200);
    const resumedText = await resumed.text();
    const resumedEvents = parseSse(resumedText).filter((e) => e.data && e.event !== 'mockora-reset');
    assert.deepEqual(
      resumedEvents.map((e) => e.data),
      ['two', 'three'],
      resumedText
    );
  });
});
