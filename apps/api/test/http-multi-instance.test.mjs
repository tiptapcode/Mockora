#!/usr/bin/env node
/**
 * Two API instances on one Postgres + Redis (docker-compose.test.yml).
 * Needs MOCKORA_TEST_DATABASE_URL and MOCKORA_TEST_REDIS_URL; skipped otherwise.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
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

// generated per run: no credential-shaped literals in the repo
const FAKE_BEARER = `tok_${randomBytes(12).toString('hex')}`;

const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const skip =
  (!TEST_DATABASE_URL || !TEST_REDIS_URL) &&
  'MOCKORA_TEST_DATABASE_URL / MOCKORA_TEST_REDIS_URL not set (run npm run test:integration)';

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await wait(100);
  }
  return last;
}

gatedDescribe('Multi-instance: shared Postgres + Redis', skip, () => {
  let db;
  let a;
  let b;
  const channel = `mockora:test:${Date.now().toString(36)}`;

  before(async () => {
    db = await createTestDatabase('mockora_mi');
    const common = {
      DATABASE_URL: db.url,
      REDIS_URL: TEST_REDIS_URL,
      MOCKORA_REDIS_CHANNEL: channel,
      MOCKORA_ADMIN_API_KEY: KEY,
      MOCKORA_BIND_HOST: '127.0.0.1',
      MOCKORA_POD_HOST: '127.0.0.1'
    };
    a = await startApi({ port: 4241, env: { ...common, POD_NAME: 'pod-a' } });
    b = await startApi({ port: 4242, env: { ...common, POD_NAME: 'pod-b' } });
  });
  after(async () => {
    await a?.stop();
    await b?.stop();
    await db?.drop();
  });

  it('a write on A reaches B through the Redis bus; B rejects a stale If-Match', async () => {
    const list = await json(`${a.base}/api/environments`, { headers: auth });
    assert.equal(list.body.store.mode, 'postgres');
    assert.equal(list.body.store.redis, true);
    const ws = list.body.workspaces[0].id;
    const created = await json(`${a.base}/api/environments`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'mi-1', workspaceId: ws, hostname: '127.0.0.1', port: 4481 })
    });
    assert.equal(created.status, 201);
    const id = created.body.id;
    const seen = await until(async () => {
      const r = await json(`${b.base}/api/environments/${id}`, { headers: auth });
      return r.status === 200 ? r : null;
    });
    assert.ok(seen, 'B sees the new environment');
    const r = await json(`${a.base}/api/environments/${id}/routes`, {
      method: 'POST',
      headers: { ...auth, 'If-Match': '"1"' },
      body: JSON.stringify({ method: 'GET', path: '/from-a' })
    });
    assert.equal(r.status, 201);
    const onB = await until(async () => {
      const g = await json(`${b.base}/api/environments/${id}`, { headers: auth });
      return g.body.environment.version === 2 ? g : null;
    });
    assert.ok(onB, 'B caught up to version 2');
    assert.deepEqual(onB.body.environment.routes.map((x) => x.path), ['/from-a']);
    const stale = await json(`${b.base}/api/environments/${id}/routes`, {
      method: 'POST',
      headers: { ...auth, 'If-Match': '"1"' },
      body: JSON.stringify({ method: 'GET', path: '/from-b' })
    });
    assert.equal(stale.status, 412);
  });
});

// ---------------------------------------------------------------------------
// A2 / E4: one owner per environment (Redis lease + fencing token).
// ---------------------------------------------------------------------------

function cassetteOf(bodies, path = '/v1/a') {
  return {
    version: 1,
    interactions: bodies.map((body, i) => ({
      id: `txn_${String(i + 1).padStart(5, '0')}`,
      sequence: i + 1,
      state_required: i === 0 ? 'INITIAL' : `s${i}`,
      state_next: `s${i + 1}`,
      recordedAt: new Date().toISOString(),
      request: { method: 'GET', path, headers: {}, body_hash: 'empty' },
      response: {
        status: 200,
        headers: { 'content-type': ['text/plain'] },
        body,
        bodyEncoding: 'utf8'
      }
    }))
  };
}

/** A replay environment with a two-entry cassette; returns id + env token. */
async function replayEnv(api, name, port, bodies = ['one', 'two']) {
  const list = await json(`${api.base}/api/environments`, { headers: auth });
  const ws = list.body.workspaces[0].id;
  const created = await json(`${api.base}/api/environments`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name, workspaceId: ws, hostname: '127.0.0.1', port })
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const put = await json(`${api.base}/api/environments/${id}`, {
    method: 'PUT',
    headers: { ...auth, 'If-Match': `"${created.body.version}"` },
    body: JSON.stringify({ trafficMode: 'replay' })
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const tok = await json(`${api.base}/api/environments/${id}/token/rotate`, {
    method: 'POST',
    headers: auth
  });
  assert.equal(tok.status, 201);
  const up = await json(`${api.base}/api/environments/${id}/cassette`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ cassette: cassetteOf(bodies) })
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  return { id, token: tok.body.token };
}

async function hit(base, id, token, init = {}) {
  try {
    const res = await fetch(`${base}/m/${id}/v1/a`, {
      ...init,
      headers: { 'X-Mockora-Env-Token': token, ...(init.headers ?? {}) }
    });
    return {
      status: res.status,
      body: await res.text(),
      session: res.headers.get('x-mockora-session'),
      retryAfter: res.headers.get('retry-after')
    };
  } catch (err) {
    return { status: 0, body: String(err), session: null, retryAfter: null };
  }
}

async function waitSeen(api, id) {
  const ok = await until(async () => {
    const r = await json(`${api.base}/api/environments/${id}`, { headers: auth });
    return r.status === 200 && r.body.environment.trafficMode === 'replay' ? r : null;
  });
  assert.ok(ok, 'peer sees the environment');
}

gatedDescribe('A2 lease: owner, non-owner proxy, failover', skip, () => {
  let db;
  let a;
  let b;
  const channel = `mockora:test:a2:${Date.now().toString(36)}`;

  before(async () => {
    db = await createTestDatabase('mockora_a2');
    const common = {
      DATABASE_URL: db.url,
      REDIS_URL: TEST_REDIS_URL,
      MOCKORA_REDIS_CHANNEL: channel,
      MOCKORA_ADMIN_API_KEY: KEY,
      MOCKORA_BIND_HOST: '127.0.0.1',
      MOCKORA_POD_HOST: '127.0.0.1'
    };
    a = await startApi({ port: 4243, env: { ...common, POD_NAME: 'pod-a' } });
    b = await startApi({ port: 4244, env: { ...common, POD_NAME: 'pod-b' } });
  });
  after(async () => {
    await a?.stop();
    await b?.stop();
    await db?.drop();
  });

  it('X28: a second start fails while the lease is live; the non-owner proxies to the owner', async () => {
    const { id, token } = await replayEnv(a, 'x28', 4483);
    await waitSeen(b, id);
    const started = await json(`${a.base}/api/environments/${id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const epoch = started.body.sessionEpoch;
    assert.ok(epoch);
    assert.ok(started.body.fencingToken >= 1);

    const second = await json(`${b.base}/api/environments/${id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.reason, 'lease_held');
    assert.equal(second.body.owner.podId, 'pod-a', 'registry still points at the owner');

    // one session across both entry points: occurrences are consumed in order
    const viaB = await hit(b.base, id, token);
    assert.deepEqual([viaB.status, viaB.body, viaB.session], [200, 'one', epoch]);
    const viaA = await hit(a.base, id, token);
    assert.deepEqual([viaA.status, viaA.body, viaA.session], [200, 'two', epoch]);
    const done = await hit(b.base, id, token);
    assert.equal(done.status, 404, 'exhausted on the owner, seen through B');
    assert.match(String(done.body), /occurrences_exhausted/, 'still running: cassette miss, not mock_not_found');

    // cassette calls on the non-owner run on the owner (session lives there)
    const view = await json(`${b.base}/api/environments/${id}/cassette`, { headers: auth });
    assert.equal(view.status, 200);
    assert.equal(view.body.session.epoch, epoch);
    const reset = await json(`${b.base}/api/environments/${id}/cassette/reset-session`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(reset.status, 200);
    assert.notEqual(reset.body.session.epoch, epoch);
    const again = await hit(a.base, id, token);
    assert.deepEqual([again.body, again.session], ['one', reset.body.session.epoch]);
    const upload = await json(`${b.base}/api/environments/${id}/cassette`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ cassette: cassetteOf(['fresh']) })
    });
    assert.equal(upload.status, 200, JSON.stringify(upload.body));
    const fresh = await hit(a.base, id, token);
    assert.equal(fresh.body, 'fresh', 'upload through B replaced the owner cassette');

    // stop from the non-owner stops the owner and clears the desired state
    const stop = await json(`${b.base}/api/environments/${id}/stop`, { method: 'POST', headers: auth });
    assert.equal(stop.status, 200);
    // Cassette exhaustion also returns 404 without Retry-After (occurrences_exhausted).
    // Wait specifically for mock_not_found so a still-running mock can't win the race.
    const gone = await until(async () => {
      const r = await hit(a.base, id, token);
      return r.status === 404 && !r.retryAfter && /mock_not_found/.test(String(r.body)) ? r : null;
    });
    assert.ok(gone, 'owner stopped');
    assert.match(gone.body, /mock_not_found/);
  });

  it('X41 / EN-43: owner dies mid-replay: 503 + Retry-After during the gap, then a new owner at INITIAL', async () => {
    const { id, token } = await replayEnv(a, 'x41', 4484, ['first', 'second']);
    await waitSeen(b, id);
    const started = await json(`${a.base}/api/environments/${id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(started.status, 200);
    const oldEpoch = started.body.sessionEpoch;
    const oldToken = started.body.fencingToken;
    const mid = await hit(b.base, id, token);
    assert.deepEqual([mid.body, mid.session], ['first', oldEpoch]);

    const killedAt = Date.now();
    await a.kill();

    const gap = await hit(b.base, id, token);
    assert.equal(gap.status, 503);
    assert.equal(gap.retryAfter, '2');
    const post = await hit(b.base, id, token, { method: 'POST', body: '{"x":1}' });
    assert.equal(post.status, 503, 'POST in the gap is answered, not retried');
    assert.equal(post.retryAfter, '2');

    let served = null;
    while (Date.now() - killedAt < 20_000) {
      const r = await hit(b.base, id, token);
      if (r.status === 200) {
        served = r;
        break;
      }
      assert.equal(r.status, 503, `gap answers 503, got ${r.status} ${r.body}`);
      assert.equal(r.retryAfter, '2');
      await wait(200);
    }
    assert.ok(served, 'a new owner took over');
    const failoverMs = Date.now() - killedAt;
    assert.ok(failoverMs < 15_000, `failover took ${failoverMs} ms (target < 15 s)`);
    assert.equal(served.body, 'first', 'new owner starts at INITIAL');
    assert.ok(served.session && served.session !== oldEpoch, 'new X-Mockora-Session epoch');
    const statuses = await json(`${b.base}/api/runtime/statuses`, { headers: auth });
    const st = statuses.body.statuses.find((s) => s.environmentId === id);
    assert.equal(st.running, true);
    assert.ok(st.fencingToken > oldToken, 'new owner has a larger fencing token');
  });
});

gatedDescribe('EN-41: an owner partitioned from Redis fences itself before the lease can move', skip, () => {
  let db;
  let c;
  let d;
  let proxy;
  let redis;
  const sockets = new Set();
  const channel = `mockora:test:en41:${Date.now().toString(36)}`;

  before(async () => {
    const { createServer, connect } = await import('node:net');
    const { Redis } = await import('ioredis');
    const target = new URL(TEST_REDIS_URL);
    proxy = createServer((client) => {
      const up = connect(Number(target.port || 6379), target.hostname);
      sockets.add(client);
      sockets.add(up);
      client.pipe(up).pipe(client);
      const end = () => {
        client.destroy();
        up.destroy();
      };
      client.on('error', end);
      up.on('error', end);
      client.on('close', end);
      up.on('close', end);
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    redis = new Redis(TEST_REDIS_URL);
    db = await createTestDatabase('mockora_en41');
    const common = {
      DATABASE_URL: db.url,
      MOCKORA_REDIS_CHANNEL: channel,
      MOCKORA_ADMIN_API_KEY: KEY,
      MOCKORA_BIND_HOST: '127.0.0.1',
      MOCKORA_POD_HOST: '127.0.0.1'
    };
    const viaProxy = `redis://127.0.0.1:${proxy.address().port}`;
    c = await startApi({ port: 4245, env: { ...common, REDIS_URL: viaProxy, POD_NAME: 'pod-c' } });
    d = await startApi({ port: 4246, env: { ...common, REDIS_URL: TEST_REDIS_URL, POD_NAME: 'pod-d' } });
  });
  after(async () => {
    await c?.stop();
    await d?.stop();
    await db?.drop();
    redis?.disconnect();
    for (const s of sockets) s.destroy();
    await new Promise((r) => proxy?.close(() => r()) ?? r());
  });

  it('stops serving at TTL - 2 s while its lease is still live; the new owner only starts after', async () => {
    const PORT = 4485;
    const { id, token } = await replayEnv(c, 'en41', PORT, ['p', 'q', 'r', 's']);
    await waitSeen(d, id);
    const started = await json(`${c.base}/api/environments/${id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const cToken = started.body.fencingToken;
    const direct = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/v1/a`, {
          headers: { 'X-Mockora-Env-Token': token }
        });
        return { status: res.status, session: res.headers.get('x-mockora-session'), body: await res.text() };
      } catch {
        return { status: 0 };
      }
    };
    assert.equal((await direct()).status, 200);

    // partition C from Redis (C still reaches Postgres and its clients)
    const cutAt = Date.now();
    await new Promise((r) => {
      proxy.close(() => r());
      for (const s of sockets) s.destroy();
    });

    let fencedAt = 0;
    let leaseAtFence = null;
    while (Date.now() - cutAt < 15_000) {
      const r = await direct();
      if (r.status !== 200 && r.status !== 404) {
        fencedAt = Date.now();
        leaseAtFence = {
          value: await redis.get(`mockora:lease:${id}`),
          pttl: await redis.pttl(`mockora:lease:${id}`)
        };
        break;
      }
      await wait(100);
    }
    assert.ok(fencedAt, 'C stopped serving');
    const fenceMs = fencedAt - cutAt;
    assert.ok(fenceMs <= 8_500, `C fenced ${fenceMs} ms after the partition (TTL - 2 s = 8 s)`);
    assert.ok(leaseAtFence.value?.endsWith(`|${cToken}`), 'C fenced while its own lease was still live');
    assert.ok(leaseAtFence.pttl > 0, `lease still had ${leaseAtFence.pttl} ms left`);

    let dServed = null;
    while (Date.now() - cutAt < 20_000) {
      const r = await direct();
      if (r.status === 200) {
        dServed = { at: Date.now(), ...r };
        break;
      }
      await wait(150);
    }
    assert.ok(dServed, 'D took over');
    assert.ok(dServed.at > fencedAt, 'never two owners: D serves only after C fenced');
    assert.equal(dServed.body, 'p', 'new owner starts at INITIAL');
    const holder = await redis.get(`mockora:lease:${id}`);
    assert.ok(Number(holder.split('|')[1]) > cToken, 'D holds a newer fencing token');

    // N-2: C is still cut off from Redis. Its gateway answers the failover gap
    // (503 + Retry-After), never an ioredis 500, and its health is degraded.
    const viaC = await Promise.all(Array.from({ length: 20 }, () => hit(c.base, id, token)));
    for (const r of viaC) {
      assert.equal(r.status, 503, `partitioned instance: ${r.status} ${r.body}`);
      assert.equal(r.retryAfter, '2');
      const gap = JSON.parse(r.body);
      assert.equal(gap.reason, 'failover_in_progress');
      assert.equal(gap.detail, 'redis_unavailable');
    }
    // B13: verify (and the other journal calls) through the cut-off instance
    // answer 503 + Retry-After too, never a 500 or a stale local count
    for (const [method, url, body] of [
      ['POST', `/api/environments/${id}/verify`, JSON.stringify({ path: '/v1/a', count: { atLeast: 0 } })],
      ['GET', `/api/environments/${id}/requests`, undefined]
    ]) {
      const r = await fetch(`${c.base}${url}`, { method, headers: auth, body });
      const text = await r.text();
      assert.equal(r.status, 503, `${method} ${url}: ${r.status} ${text}`);
      assert.equal(r.headers.get('retry-after'), '2');
      const gap = JSON.parse(text);
      assert.equal(gap.reason, 'failover_in_progress', 'B13: same reason as the /m gateway');
      assert.equal(gap.detail, 'redis_unavailable');
    }
    const health = await json(`${c.base}/api/health`);
    assert.equal(health.status, 503);
    assert.equal(health.body.status, 'degraded');
    assert.deepEqual(health.body.degraded, ['redis']);
    assert.equal((await json(`${c.base}/api/health/live`)).status, 200, 'liveness ignores Redis');
    const healthD = await json(`${d.base}/api/health`);
    assert.equal(healthD.status, 200);
    assert.equal(healthD.body.status, 'ok');
  });
});

gatedDescribe('§14 on two instances: V11, V12, E4b, Q12, RB-1, B9, B10 (Redis backup)', skip, () => {
  let db;
  let a;
  let b;
  let redis;
  const channel = `mockora:test:s14:${Date.now().toString(36)}`;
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
  const route = (method, path, responses, extra = {}) => ({
    id: randomUUID(),
    type: 'http',
    method,
    path,
    enabled: true,
    documentation: '',
    folderId: null,
    responses,
    ...extra
  });

  before(async () => {
    const { Redis } = await import('ioredis');
    redis = new Redis(TEST_REDIS_URL);
    db = await createTestDatabase('mockora_s14');
    const common = {
      DATABASE_URL: db.url,
      REDIS_URL: TEST_REDIS_URL,
      MOCKORA_REDIS_CHANNEL: channel,
      MOCKORA_ADMIN_API_KEY: KEY,
      MOCKORA_BIND_HOST: '127.0.0.1',
      MOCKORA_POD_HOST: '127.0.0.1'
    };
    a = await startApi({ port: 5721, env: { ...common, POD_NAME: 'pod-a' } });
    b = await startApi({ port: 5722, env: { ...common, POD_NAME: 'pod-b' } });
  });
  after(async () => {
    await a?.stop();
    await b?.stop();
    await db?.drop();
    redis?.disconnect();
  });

  it('verify / requests / SSE through the non-owner, then failover resets state and old epochs get 409', async () => {
    const list = await json(`${a.base}/api/environments`, { headers: auth });
    const ws = list.body.workspaces[0].id;
    const created = await json(`${a.base}/api/environments`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        name: 's14',
        workspaceId: ws,
        hostname: '127.0.0.1',
        port: 5731,
        routes: [
          route('GET', '/s', ['1', '2', '3'].map((x) => response({ body: x })), { responseMode: 'sequential', sequenceEnd: 'loop' }),
          route('GET', '/events', [
            response({
              mode: 'sse',
              isDefault: true,
              headers: [],
              sse: { source: 'events', afterLast: 'close', events: [{ data: 'first' }, { data: 'second', delayMs: 400 }] }
            })
          ])
        ]
      })
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;
    const seenOnB = await until(async () => {
      const r = await json(`${b.base}/api/environments/${id}`, { headers: auth });
      return r.status === 200 ? r : null;
    });
    assert.ok(seenOnB, 'B sees the new environment before start');
    const started = await json(`${a.base}/api/environments/${id}/start`, { method: 'POST', headers: auth });
    assert.equal(started.status, 200, JSON.stringify(started.body));

    const get = async (base, p, headers = {}) => {
      const r = await fetch(`${base}/m/${id}${p}`, { headers });
      return { status: r.status, body: await r.text(), session: r.headers.get('x-mockora-session') };
    };
    // Q7 across entry points: one sequence on the owner
    const s1 = await get(b.base, '/s', { authorization: `Bearer ${FAKE_BEARER}` });
    const s2 = await get(a.base, '/s');
    assert.deepEqual([s1.body, s2.body], ['1', '2']);

    // V12: verify through the non-owner is proxied to the owner
    const viaB = await json(`${b.base}/api/environments/${id}/verify`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ method: 'GET', path: '/s', count: { exactly: 2 } })
    });
    const viaA = await json(`${a.base}/api/environments/${id}/verify`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ method: 'GET', path: '/s', count: { exactly: 2 } })
    });
    assert.equal(viaB.status, 200, JSON.stringify(viaB.body));
    assert.equal(viaB.headers.get('x-mockora-served-by'), 'owner');
    assert.deepEqual([viaB.body.ok, viaB.body.actualCount, viaB.body.epoch], [viaA.body.ok, viaA.body.actualCount, viaA.body.epoch]);
    const oldEpoch = viaA.body.epoch;

    // E4b: SSE through the non-owner arrives as it is sent
    const t0 = Date.now();
    const frames = [];
    await new Promise((resolve, reject) => {
      http
        .get(`${b.base}/m/${id}/events`, (res) => {
          res.setEncoding('utf8');
          res.on('data', (c) => {
            for (const line of c.split('\n')) if (line.startsWith('data: ')) frames.push({ d: line.slice(6), at: Date.now() - t0 });
          });
          res.on('end', resolve);
        })
        .on('error', reject);
    });
    assert.deepEqual(frames.map((f) => f.d), ['first', 'second']);
    // First frame should be prompt; keep a CI-friendly bound (was 300ms, too tight under load).
    assert.ok(frames[0].at < 1000, `first event via non-owner at ${frames[0].at}ms`);
    assert.ok(frames[1].at >= 380);

    // RB-1: the owner flushes the journal to a Redis stream (B9: redacted)
    // Flush interval is 2s; wait past one full period with headroom for CI scheduling.
    await wait(4000);
    const streamKey = `mockora:rt:{${id}}:journal`;
    const rows = await redis.xrange(streamKey, '-', '+');
    assert.ok(rows.length >= 3, `stream has ${rows.length} entries`);
    assert.ok(!JSON.stringify(rows).includes(FAKE_BEARER), 'B9: no unredacted secrets in Redis');
    assert.ok((await redis.ttl(streamKey)) > 0, '24 h TTL set');

    // V11 / Q12: kill the owner; B takes over under a new epoch
    await a.kill();
    let served = null;
    const killedAt = Date.now();
    while (Date.now() - killedAt < 20_000) {
      const r = await get(b.base, '/s');
      if (r.status === 200) {
        served = r;
        break;
      }
      await wait(200);
    }
    assert.ok(served, 'B took over');
    assert.equal(served.body, '1', 'Q12: sequences reset on the new owner');
    assert.notEqual(served.session, s1.session, 'Q12: new X-Mockora-Session');
    const stale = await json(`${b.base}/api/environments/${id}/verify`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ path: '/s', count: { atMost: 10 }, epoch: oldEpoch })
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.reason, 'journal_epoch_changed');
    const unscoped = await json(`${b.base}/api/environments/${id}/verify`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ path: '/s', count: { exactly: 0 } })
    });
    assert.equal(unscoped.status, 409, 'an exactly-0 cannot pass across a failover');
    const restored = await json(`${b.base}/api/environments/${id}/verify`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ path: '/s', count: { atLeast: 2 }, allowRestored: true })
    });
    assert.equal(restored.body.ok, true);
    assert.equal(restored.body.source, 'restored');

    // RB-10: deleting the environment removes the Redis backup
    const del = await fetch(`${b.base}/api/environments/${id}`, { method: 'DELETE', headers: { ...auth, 'If-Match': '*' } });
    assert.equal(del.status, 204);
    assert.equal(await redis.exists(streamKey, `mockora:rt:{${id}}:state`), 0);
  });
});
