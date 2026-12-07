#!/usr/bin/env node
/**
 * F2: secrets never reach the stored request log, the SSE stream or the
 * cassette, not even for an admin, because they are redacted at capture time.
 * Every secret is generated per run.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey, wait } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const fake = (label) => `${label}_${randomBytes(12).toString('hex')}`;
const BEARER = fake('bt');
const COOKIE = fake('ck');
const EXTRA = fake('xh');

describe('traffic capture redaction through the API (F2)', () => {
  let api;
  let env;
  const mockPort = 4625;

  before(async () => {
    api = await startApi({ port: 4624, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_REDACT_HEADERS: 'x-team-secret', RATE_LIMIT_MAX: '100000' } });
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    const created = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'Redaction', port: mockPort, workspaceId: list.body.workspaces[0].id })
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    env = created.body.id;
    const route = await json(`${api.base}/api/environments/${env}/routes`, {
      method: 'POST',
      headers: { ...admin, 'If-Match': '*' },
      body: JSON.stringify({ method: 'GET', path: '/ping' })
    });
    assert.equal(route.status, 201, JSON.stringify(route.body));
    const started = await json(`${api.base}/api/environments/${env}/start`, { method: 'POST', headers: admin });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });
  after(async () => {
    await api?.stop();
  });

  it('the SSE event, GET /logs (as admin) and the journal list carry no token', async () => {
    const ctl = new AbortController();
    const res = await fetch(`${api.base}/api/events`, { headers: admin, signal: ctl.signal });
    assert.equal(res.status, 200);
    let sse = '';
    const reader = res.body.getReader();
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          sse += Buffer.from(value).toString('utf8');
        }
      } catch {
        /* aborted */
      }
    })();
    const hit = await fetch(`http://127.0.0.1:${mockPort}/ping`, {
      headers: { authorization: `Bearer ${BEARER}`, cookie: `sid=${COOKIE}`, 'x-team-secret': EXTRA, 'x-request-id': 'keep-me' }
    });
    assert.equal(hit.status, 200);
    await wait(400);
    ctl.abort();
    await pump;
    const logs = await json(`${api.base}/api/environments/${env}/logs`, { headers: admin });
    assert.equal(logs.status, 200);
    const journal = await json(`${api.base}/api/environments/${env}/journal`, { headers: admin });
    for (const [name, text] of Object.entries({ sse, logs: JSON.stringify(logs.body), journal: JSON.stringify(journal.body) })) {
      for (const secret of [BEARER, COOKIE, EXTRA]) assert.ok(!text.includes(secret), `${name} leaked a secret`);
    }
    assert.ok(sse.includes('log.entry'), 'the log event was streamed');
    const entry = logs.body.logs.find((l) => l.path === '/ping');
    assert.equal(entry.requestHeaders.authorization, 'Bearer [redacted]');
    assert.equal(entry.requestHeaders['x-team-secret'], '[redacted]');
    assert.equal(entry.requestHeaders['x-request-id'], 'keep-me');
  });
});
