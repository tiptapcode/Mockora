#!/usr/bin/env node
/**
 * Postgres-mode HTTP tests (D-1). Needs MOCKORA_TEST_DATABASE_URL, e.g. from
 * `npm run test:infra` (docker-compose.test.yml). Skipped when unset.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { TEST_DATABASE_URL, createTestDatabase, json, startApi, testAdminKey } from './helpers.mjs';
import { gatedDescribe } from './gate.mjs';

const PORT = 4231;
const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

gatedDescribe('Postgres mode: versioned route/data/callback writes (D-1)', !TEST_DATABASE_URL && 'MOCKORA_TEST_DATABASE_URL not set (run npm run test:integration)', () => {
  let api;
  let db;
  const url = (p) => `${api.base}${p}`;

  before(async () => {
    db = await createTestDatabase('mockora_d1');
    api = await startApi({
      port: PORT,
      env: { DATABASE_URL: db.url, MOCKORA_ADMIN_API_KEY: KEY, MOCKORA_BIND_HOST: '127.0.0.1' }
    });
  });
  after(async () => {
    await api?.stop();
    await db?.drop();
  });

  async function createEnv(name) {
    const list = await json(url('/api/environments'), { headers: auth });
    assert.equal(list.body.store.mode, 'postgres');
    const ws = list.body.workspaces[0].id;
    const r = await json(url('/api/environments'), {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name, workspaceId: ws, hostname: '127.0.0.1' })
    });
    assert.equal(r.status, 201);
    return r.body;
  }
  const addRoute = (envId, version, path) =>
    json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${version}"` },
      body: JSON.stringify({ method: 'GET', path })
    });
  const putRoute = (envId, version, route) =>
    json(url(`/api/environments/${envId}/routes/${route.id}`), {
      method: 'PUT',
      headers: { ...auth, ...(version !== undefined ? { 'If-Match': `"${version}"` } : {}) },
      body: JSON.stringify(route)
    });
  const apiEnv = async (id) => (await json(url(`/api/environments/${id}`), { headers: auth })).body.environment;
  async function dbEnv(id) {
    const r = await db.query('SELECT version, definition FROM environments WHERE id = $1', [id]);
    return { version: r.rows[0].version, paths: r.rows[0].definition.routes.map((x) => x.path) };
  }
  async function indexPaths(id) {
    const r = await db.query('SELECT path FROM route_index WHERE environment_id = $1 ORDER BY path', [id]);
    return r.rows.map((x) => x.path);
  }

  it('route writes need If-Match: 428 missing, 400 garbage, 412 stale, 200 current', async () => {
    const env = await createEnv('d1-basics');
    let r = await json(url(`/api/environments/${env.id}/routes`), {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ method: 'GET', path: '/x' })
    });
    assert.equal(r.status, 428);
    r = await addRoute(env.id, 1, '/x');
    assert.equal(r.status, 201);
    assert.equal(r.headers.get('etag'), '"2"');
    const route = r.body.routes[0];
    r = await putRoute(env.id, 1, { ...route, path: '/stale' });
    assert.equal(r.status, 412);
    assert.equal(r.body.version, 2);
    r = await json(url(`/api/environments/${env.id}/routes/${route.id}`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': 'nope' },
      body: JSON.stringify(route)
    });
    assert.equal(r.status, 400);
    r = await putRoute(env.id, 2, { ...route, path: '/x2' });
    assert.equal(r.status, 200);
    assert.deepEqual((await dbEnv(env.id)).paths, ['/x2']);
    assert.deepEqual(await indexPaths(env.id), ['/x2']);
    r = await json(url(`/api/environments/${env.id}/routes/00000000-0000-4000-8000-000000000000`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': '"3"' },
      body: JSON.stringify({ path: '/ghost' })
    });
    assert.equal(r.status, 404);
  });

  it('D-1: concurrent PUTs to different routes of one env never 500 and never diverge (10 runs)', async () => {
    for (let i = 0; i < 10; i++) {
      const env = await createEnv(`d1-race-${i}`);
      let r = await addRoute(env.id, env.version, '/a');
      r = await addRoute(env.id, r.body.version, '/b');
      const v = r.body.version;
      const [ra, rb] = r.body.routes;
      const [x, y] = await Promise.all([
        putRoute(env.id, v, { ...ra, path: '/a1' }),
        putRoute(env.id, v, { ...rb, path: '/b2' })
      ]);
      const statuses = [x.status, y.status].sort();
      assert.deepEqual(statuses, [200, 412], `run ${i}: ${x.status}/${y.status} ${JSON.stringify(x.body?.error ?? y.body?.error)}`);
      const fromApi = await apiEnv(env.id);
      const fromDb = await dbEnv(env.id);
      assert.equal(fromApi.version, fromDb.version, `run ${i}: version`);
      assert.deepEqual(fromApi.routes.map((x) => x.path), fromDb.paths, `run ${i}: API vs DB`);
      assert.deepEqual(await indexPaths(env.id), [...fromDb.paths].sort(), `run ${i}: route_index`);
      // the loser retries on the fresh version and both edits persist
      const loser = x.status === 412 ? { route: ra, path: '/a1' } : { route: rb, path: '/b2' };
      r = await putRoute(env.id, fromApi.version, { ...loser.route, path: loser.path });
      assert.equal(r.status, 200);
      assert.deepEqual((await dbEnv(env.id)).paths, ['/a1', '/b2']);
      assert.deepEqual(await indexPaths(env.id), ['/a1', '/b2']);
    }
  });

  it('D-1: a burst of 8 writers on one version yields exactly one 200, the rest 412, cache == DB', async () => {
    const env = await createEnv('d1-burst');
    let r = await addRoute(env.id, env.version, '/r');
    const v = r.body.version;
    const route = r.body.routes[0];
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => putRoute(env.id, v, { ...route, path: `/r${i}` }))
    );
    const codes = results.map((x) => x.status);
    assert.equal(codes.filter((c) => c === 200).length, 1, codes.join(','));
    assert.equal(codes.filter((c) => c === 412).length, 7, codes.join(','));
    const fromApi = await apiEnv(env.id);
    const fromDb = await dbEnv(env.id);
    assert.deepEqual(fromApi.routes.map((x) => x.path), fromDb.paths);
    assert.deepEqual(await indexPaths(env.id), fromDb.paths);
  });

  it('data and callbacks are versioned too (428 / 412 / 200)', async () => {
    const env = await createEnv('d1-data');
    let r = await json(url(`/api/environments/${env.id}/data`), {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify([])
    });
    assert.equal(r.status, 428);
    r = await json(url(`/api/environments/${env.id}/data`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': `"${env.version}"` },
      body: JSON.stringify([{ id: 'users', name: 'users', value: '[]' }])
    });
    assert.equal(r.status, 200);
    r = await json(url(`/api/environments/${env.id}/callbacks`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': `"${env.version}"` },
      body: JSON.stringify([])
    });
    assert.equal(r.status, 412);
    r = await json(url(`/api/environments/${env.id}/callbacks`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': r.headers.get('etag') },
      body: JSON.stringify([])
    });
    assert.equal(r.status, 200);
  });

  it('D-3: reorder is versioned in Postgres (428 / 412 / bump), concurrent reorders: one wins', async () => {
    const e1 = await createEnv('d3-a');
    const e2 = await createEnv('d3-b');
    const list = await json(url('/api/environments'), { headers: auth });
    const ws = list.body.workspaces[0];
    const ids = (await json(url(`/api/environments?workspaceId=${ws.id}`), { headers: auth })).body.environments.map((e) => e.id);
    const reorder = (order, ifMatch) =>
      json(url(`/api/workspaces/${ws.id}/environments/reorder`), {
        method: 'PUT',
        headers: { ...auth, ...(ifMatch !== undefined ? { 'If-Match': ifMatch } : {}) },
        body: JSON.stringify({ orderedIds: order })
      });
    assert.equal((await reorder(ids)).status, 428);
    const v = ws.envOrderVersion;
    const [x, y] = await Promise.all([reorder([...ids].reverse(), `"${v}"`), reorder(ids.slice(1).concat(ids[0]), `"${v}"`)]);
    assert.deepEqual([x.status, y.status].sort(), [200, 412]);
    const winner = x.status === 200 ? x : y;
    const row = await db.query('SELECT env_order_version FROM workspaces WHERE id = $1', [ws.id]);
    assert.equal(row.rows[0].env_order_version, v + 1);
    const dbOrder = await db.query('SELECT id FROM environments WHERE workspace_id = $1 ORDER BY sort_order', [ws.id]);
    assert.deepEqual(dbOrder.rows.map((r) => r.id), winner.body.environments.map((e) => e.id));
    const moved = await db.query('SELECT version FROM environments WHERE id = ANY($1::uuid[])', [[e1.id, e2.id]]);
    assert.ok(moved.rows.some((r) => r.version > 1), 'moved environments were bumped');
  });

  it('X24 / P-8: deleting an environment cascades its cassette rows', async () => {
    const env = await createEnv('x24');
    const interaction = (n) => ({
      id: `txn_${n}`,
      sequence: n,
      state_required: '',
      state_next: `s${n}`,
      recordedAt: new Date().toISOString(),
      request: { method: 'GET', path: `/p${n}`, headers: {}, body_hash: '' },
      response: { status: 200, headers: {}, body: 'x', bodyEncoding: 'utf8' }
    });
    let r = await json(url(`/api/environments/${env.id}/cassette`), {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ cassette: { version: 1, interactions: [interaction(1), interaction(2)] } })
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    let rows = await db.query('SELECT count(*)::int AS n FROM cassette_interactions WHERE environment_id = $1', [env.id]);
    assert.equal(rows.rows[0].n, 2);
    r = await json(url(`/api/environments/${env.id}`), { method: 'DELETE', headers: { ...auth, 'If-Match': '*' } });
    assert.equal(r.status, 204);
    rows = await db.query('SELECT count(*)::int AS n FROM cassette_interactions WHERE environment_id = $1', [env.id]);
    assert.equal(rows.rows[0].n, 0);
  });
});
