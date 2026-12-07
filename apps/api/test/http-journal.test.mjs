#!/usr/bin/env node
/**
 * §14 over HTTP (desktop/file mode): verify / requests / journal reset,
 * scenarios reset, SSE through the /m gateway, and the file backup across an
 * API crash. V1, V2, V4, V5, V7 (CLI), V16, V17, Q5, Q11, E4, B1, B2, B10.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, postJson, root, startApi, testAdminKey, wait } from './helpers.mjs';

const PORT = 5701;
const ENV_PORT = 5711;
const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const apiEnv = { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY };

import { randomBytes, randomUUID } from 'node:crypto';

/** The caller's Authorization header (generated per run). */
const USER_AUTH = ['Bearer', randomBytes(12).toString('hex')].join(' ');

const response = (partial) => ({
  id: randomUUID(),
  label: 'r',
  enabled: true,
  statusCode: 200,
  headers: [{ key: 'Content-Type', value: 'text/plain' }],
  body: '',
  latencyMs: 0,
  isDefault: false,
  rules: [],
  rulesOperator: 'OR',
  mode: 'static',
  ...partial
});
const text = (body) => response({ label: body, body });
const route = (method, path, responses) => ({
  id: randomUUID(),
  type: 'http',
  method,
  path,
  enabled: true,
  documentation: '',
  folderId: null,
  responses
});

describe('§14 journal, verify, scenarios and SSE over HTTP (file mode)', () => {
  let api;
  let envId;

  const placeOrder = (amount) =>
    fetch(`${api.base}/m/${envId}/v1/orders?api_key=k-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: USER_AUTH },
      body: JSON.stringify({ amount })
    }).then((r) => r.text());

  const verify = (body) =>
    postJson(`${api.base}/api/environments/${envId}/verify`, auth, body);

  before(async () => {
    api = await startApi({ port: PORT, env: apiEnv });
    const created = await postJson(`${api.base}/api/environments`, auth, {
        name: 'Journal',
        port: ENV_PORT,
        hostname: '127.0.0.1',
        routes: [
          route('POST', '/v1/orders', [text('ordered')]),
          route('GET', '/pay', [
              { ...text('pending'), scenario: { name: 'p1', requiredState: 'Started', newState: 'pending' } },
              { ...text('settled'), scenario: { name: 'p1', requiredState: 'pending', newState: 'settled' } },
              { ...text('done'), scenario: { name: 'p1', requiredState: 'settled' } }
          ]),
          route('GET', '/events', [
              response({
                label: 'sse',
                mode: 'sse',
                isDefault: true,
                headers: [],
                sse: {
                  source: 'events',
                  afterLast: 'close',
                  events: [
                    { event: 'a', data: 'first', delayMs: 0 },
                    { event: 'b', data: 'second', delayMs: 400 }
                  ]
                }
              })
          ])
        ]
      });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    envId = created.body.id;
    const started = await json(`${api.base}/api/environments/${envId}/start`, { method: 'POST', headers: auth });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });

  after(async () => {
    await api?.stop();
  });

  it('V1 / V2: verify exactly 1, then a failing exactly 1 with both matches', async () => {
    assert.equal(await placeOrder(50000), 'ordered');
    let r = await verify({ method: 'POST', path: '/v1/orders', count: { exactly: 1 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.ok(r.body.epoch);
    await placeOrder(1);
    r = await verify({ method: 'POST', path: '/v1/orders', count: 1 });
    assert.equal(r.body.ok, false);
    assert.equal(r.body.actualCount, 2);
    assert.equal(r.body.matches.length, 2);
    r = await verify({ method: 'POST', path: '/v1/orders', body: { jsonPath: '$.amount == 50000' }, count: 1 });
    assert.equal(r.body.ok, true, 'V3 over HTTP');
    // V6 over HTTP
    const listed = await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth });
    const e = listed.body.requests[0];
    assert.equal(e.headers.authorization, '[REDACTED]');
    assert.equal(e.query.api_key, '[REDACTED]');
  });

  it('Q7: a header matcher on a redacted secret matches by its per-org HMAC; the API never returns it', async () => {
    // the V1 / V2 orders were sent with this Authorization header
    const hit = await verify({ method: 'POST', path: '/v1/orders', headers: { Authorization: USER_AUTH }, count: { atLeast: 1 } });
    assert.equal(hit.status, 200, JSON.stringify(hit.body));
    assert.equal(hit.body.ok, true);
    assert.equal(hit.body.matches.at(-1).headers.authorization, '[REDACTED]');
    const miss = await verify({ method: 'POST', path: '/v1/orders', headers: { authorization: `${USER_AUTH}-other` }, count: { atLeast: 1 } });
    assert.equal(miss.body.ok, false);
    assert.equal(miss.body.actualCount, 0);
    const listed = await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth });
    for (const body of [hit.body, miss.body, listed.body]) {
      const text = JSON.stringify(body);
      assert.equal(text.includes('secretHeaderHmacs'), false);
      assert.equal(text.includes(USER_AUTH.split(' ')[1]), false);
    }
  });

  it('CV-10: a bad regex is a 400; an old epoch is a 409 journal_epoch_changed', async () => {
    let r = await verify({ pathRegex: '(a)\\1' });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, 'invalid_verify_request');
    r = await verify({ path: '/v1/orders', count: { atLeast: 1 }, epoch: '00000000-0000-4000-8000-000000000000' });
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'journal_epoch_changed');
  });

  it('V4 / V16: unmatched requests are listed; admin calls never reach the journal', async () => {
    await (await fetch(`${api.base}/m/${envId}/nope`)).arrayBuffer();
    const before = (await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth })).body.total;
    for (let i = 0; i < 3; i += 1) {
      await json(`${api.base}/api/environments/${envId}`, { headers: auth });
      await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth });
    }
    const r = await json(`${api.base}/api/environments/${envId}/requests?unmatched=true`, { headers: auth });
    assert.equal(r.body.requests.length, 1);
    assert.equal(r.body.requests[0].path, '/nope');
    const after = (await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth })).body.total;
    assert.equal(after, before, 'admin reads added nothing');
    assert.ok(!r.body.requests.some((x) => x.path.startsWith('/api/')));
    // CV-9 / CV-10: matchedBy filters to one value; an unknown value is a 400
    const misses = await json(`${api.base}/api/environments/${envId}/requests?matchedBy=miss`, { headers: auth });
    assert.equal(misses.status, 200);
    assert.ok(misses.body.requests.length >= 1 && misses.body.requests.every((x) => x.matchedBy === 'miss'));
    const bad = await json(`${api.base}/api/environments/${envId}/requests?matchedBy=replay`, { headers: auth });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.reason, 'invalid_verify_request');
  });

  it('V7 / CV-5: mockora verify exits non-zero with a readable diff, zero on success', () => {
    const cli = path.join(root, 'packages/cli/dist/cli.js');
    const env = { ...process.env, MOCKORA_API_URL: api.base, MOCKORA_API_KEY: KEY };
    const fail = spawnSync(process.execPath, [cli, 'verify', '--env', envId, '--method', 'POST', '--path', '/v1/orders', '--count', '1'], { env, encoding: 'utf8' });
    assert.equal(fail.status, 1, fail.stdout + fail.stderr);
    assert.match(fail.stdout + fail.stderr, /expected exactly 1, got 2/);
    const ok = spawnSync(process.execPath, [cli, 'verify', '--env', envId, '--method', 'POST', '--path', '/v1/orders', '--at-least', '2'], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const near = spawnSync(process.execPath, [cli, 'verify', '--env', envId, '--method', 'GET', '--path', '/v1/orders', '--count', '1'], { env, encoding: 'utf8' });
    assert.equal(near.status, 1);
    assert.match(near.stdout + near.stderr, /near-miss/i);
    assert.match(near.stdout + near.stderr, /method/);
  });

  it('Q5 / Q11 / V17: scenarios reset over HTTP; journal and scenarios reset independently', async () => {
    const pay = () => fetch(`${api.base}/m/${envId}/pay`).then((r) => r.text());
    assert.deepEqual([await pay(), await pay(), await pay()], ['pending', 'settled', 'done']);
    let s = await json(`${api.base}/api/environments/${envId}/scenarios`, { headers: auth });
    assert.equal(s.body.scenarios.p1, 'settled');
    const total = (await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth })).body.total;
    s = await json(`${api.base}/api/environments/${envId}/scenarios/reset`, { method: 'POST', headers: auth, body: '{}' });
    assert.equal(s.status, 200);
    assert.equal(await pay(), 'pending');
    assert.equal((await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth })).body.total, total + 1, 'journal kept');
    const reset = await json(`${api.base}/api/environments/${envId}/requests`, { method: 'DELETE', headers: auth });
    assert.equal(reset.status, 200);
    assert.equal((await verify({ path: '/v1/orders', count: 0 })).body.ok, true, 'V5');
    assert.equal(await pay(), 'settled', 'scenario kept across a journal reset');
  });

  it('E4: SSE through the /m gateway is not buffered (first event before the last is sent)', async () => {
    const got = await new Promise((resolve, reject) => {
      const t0 = Date.now();
      const frames = [];
      http
        .get(`${api.base}/m/${envId}/events`, (res) => {
          res.setEncoding('utf8');
          let buf = '';
          res.on('data', (c) => {
            buf += c;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const data = block.split('\n').find((l) => l.startsWith('data: '));
              if (data) frames.push({ data: data.slice(6), at: Date.now() - t0 });
            }
          });
          res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], frames }));
        })
        .on('error', reject);
    });
    assert.equal(got.status, 200);
    assert.match(got.type, /text\/event-stream/);
    assert.deepEqual(got.frames.map((f) => f.data), ['first', 'second']);
    assert.ok(got.frames[0].at < 300, `first event at ${got.frames[0].at}ms (unbuffered)`);
    assert.ok(got.frames[1].at >= 380, `second at ${got.frames[1].at}ms`);
  });

  it('B1 / B2 / B3 over HTTP: after an API crash, exactly and atMost(+allowRestored) are 409, atLeast+allowRestored passes', async () => {
    await placeOrder(7);
    await wait(2500); // RB-3: one 2 s flush
    await api.kill();
    api = await startApi({ port: PORT, env: apiEnv, dataDir: api.dataDir });
    const started = await json(`${api.base}/api/environments/${envId}/start`, { method: 'POST', headers: auth });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    let r = await verify({ path: '/v1/orders', count: { exactly: 1 } });
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'journal_epoch_changed');
    // B3: atMost stays 409 even with allowRestored (RB-7: no override)
    r = await verify({ path: '/v1/orders', count: { atMost: 5 }, allowRestored: true });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'journal_epoch_changed');
    r = await verify({ path: '/v1/orders', count: { atLeast: 1 }, allowRestored: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.source, 'restored');
    const listed = await json(`${api.base}/api/environments/${envId}/requests`, { headers: auth });
    assert.ok(listed.body.requests.some((e) => e.restored === true && e.epoch !== listed.body.epoch), 'RB-8');
  });

  it('B10 / RB-10: deleting the environment removes its backup', async () => {
    const dir = path.join(api.dataDir, 'runtime', envId);
    assert.ok(existsSync(dir));
    const del = await fetch(`${api.base}/api/environments/${envId}`, { method: 'DELETE', headers: { ...auth, 'If-Match': '*' } });
    assert.equal(del.status, 204);
    assert.ok(!existsSync(dir));
    const r = await verify({ path: '/v1/orders' });
    assert.equal(r.status, 404);
  });
});

describe('RB-4: the file backup follows MOCKORA_JOURNAL_MAX_BYTES (index.ts wiring)', () => {
  const CAP = 1024 * 1024; // the minimum the env var accepts
  let api;
  let envId;
  before(async () => {
    api = await startApi({ port: 5702, env: { ...apiEnv, MOCKORA_JOURNAL_MAX_BYTES: String(CAP) } });
    const created = await postJson(`${api.base}/api/environments`, auth, { name: 'Cap', port: 5712, hostname: '127.0.0.1', routes: [route('POST', '/big', [text('ok')])] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    envId = created.body.id;
    const started = await json(`${api.base}/api/environments/${envId}/start`, { method: 'POST', headers: auth });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });
  after(() => api?.stop());

  it('~2.4 MB of journaled bodies leave requests.jsonl within 1.5x the configured 1 MiB cap', async () => {
    const body = 'x'.repeat(60 * 1024); // under the 64 KB journal body cap
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${api.base}/m/${envId}/big`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
      assert.equal(r.status, 200);
      await r.arrayBuffer();
    }
    const file = path.join(api.dataDir, 'runtime', envId, 'requests.jsonl');
    for (let i = 0; i < 40 && !existsSync(file); i += 1) await wait(200);
    await wait(2500); // RB-3: at least one more 2 s flush
    assert.ok(existsSync(file), 'backup written');
    const size = statSync(file).size;
    // with the old fixed 64 MB caps the file kept all ~2.4 MB
    assert.ok(size <= CAP * 1.5, `requests.jsonl is ${size} bytes, cap ${CAP}`);
    assert.ok(size > 0);
  });
});

describe('D7: journal cursor paging over HTTP', () => {
  let api;
  let envId;
  before(async () => {
    api = await startApi({ port: 5703, env: apiEnv });
    const created = await postJson(`${api.base}/api/environments`, auth, { name: 'Paging', port: 5713 });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    envId = created.body.id;
    const started = await json(`${api.base}/api/environments/${envId}/start`, { method: 'POST', headers: auth });
    assert.equal(started.status, 200, JSON.stringify(started.body));
  });
  after(async () => {
    await api?.stop();
  });

  it('D7: unmatched requests page with an opaque cursor; no cursor = newest page', async () => {
    for (let i = 0; i < 5; i++) await (await fetch(`${api.base}/m/${envId}/page-${i}`)).arrayBuffer();
    await wait(50);
    const base = `${api.base}/api/environments/${envId}/requests?unmatched=true&limit=2`;
    const first = await json(base, { headers: auth });
    assert.equal(first.status, 200);
    assert.equal(first.body.requests.length, 2);
    assert.equal(typeof first.body.nextCursor, 'string');
    const seen = [...first.body.requests];
    let cursor = first.body.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 50) {
      const next = await json(`${base}&cursor=${encodeURIComponent(cursor)}`, { headers: auth });
      assert.equal(next.status, 200, JSON.stringify(next.body));
      seen.unshift(...next.body.requests);
      cursor = next.body.nextCursor;
    }
    const seqs = seen.map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, 'no duplicates across pages');
    assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, 'oldest first overall');
    const paths = seen.map((e) => e.path);
    for (let i = 0; i < 5; i++) assert.ok(paths.includes(`/page-${i}`), `page-${i} listed`);
    const bad = await json(`${base}&cursor=not-a-cursor`, { headers: auth });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.reason, 'invalid_cursor');
  });

});
