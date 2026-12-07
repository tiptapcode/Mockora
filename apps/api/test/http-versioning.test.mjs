#!/usr/bin/env node
/**
 * A6 versioning (If-Match / ETag), A5 hot-reload through the API, and A7
 * field stripping on save. File/desktop mode.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const PORT = 4195;
const ENV_PORT = 4461;
const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

describe('Versioning and hot-reload (file mode)', () => {
  let api;
  let envId;
  const url = (p) => `${api.base}${p}`;

  before(async () => {
    api = await startApi({ port: PORT, env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY } });
    const created = await json(url('/api/environments'), {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Versioned', port: ENV_PORT, hostname: '127.0.0.1' })
    });
    envId = created.body.id;
    assert.equal(created.body.version, 1);
  });
  after(async () => {
    await api?.stop();
  });

  const get = () => json(url(`/api/environments/${envId}`), { headers: auth });
  const put = (body, ifMatch) =>
    json(url(`/api/environments/${envId}`), {
      method: 'PUT',
      headers: { ...auth, ...(ifMatch !== undefined ? { 'If-Match': ifMatch } : {}) },
      body: JSON.stringify(body)
    });

  it('X42: GET returns an ETag; PUT without If-Match is 428, stale is 412, current is 200', async () => {
    const g = await get();
    assert.equal(g.headers.get('etag'), '"1"');
    let r = await put({ name: 'No header' });
    assert.equal(r.status, 428);
    r = await put({ name: 'Bad header' }, 'abc');
    assert.equal(r.status, 400);
    r = await put({ name: 'Renamed' }, '"1"');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('etag'), '"2"');
    assert.equal(r.body.environment.version, 2);
    r = await put({ name: 'Stale' }, '"1"');
    assert.equal(r.status, 412);
    assert.equal(r.body.version, 2);
    assert.equal(r.body.environment.name, 'Renamed');
    assert.equal((await get()).body.environment.name, 'Renamed');
    // client-supplied version in the body is ignored
    r = await put({ name: 'Again', version: 99 }, 'W/"2"');
    assert.equal(r.status, 200);
    assert.equal(r.body.environment.version, 3);
  });

  it('X29: a concurrent folder reorder and settings save cannot lose the reorder', async () => {
    let v = (await get()).body.environment.version;
    let r = await put(
      {
        folders: [
          { id: 'f-a', name: 'A', sortOrder: 0 },
          { id: 'f-b', name: 'B', sortOrder: 1 }
        ]
      },
      `"${v}"`
    );
    assert.equal(r.status, 200);
    v = r.body.environment.version;
    const [reorder, settings] = await Promise.all([
      put(
        {
          folders: [
            { id: 'f-b', name: 'B', sortOrder: 0 },
            { id: 'f-a', name: 'A', sortOrder: 1 }
          ]
        },
        `"${v}"`
      ),
      put(
        {
          latencyMs: 5,
          folders: [
            { id: 'f-a', name: 'A', sortOrder: 0 },
            { id: 'f-b', name: 'B', sortOrder: 1 }
          ]
        },
        `"${v}"`
      )
    ]);
    assert.deepEqual([reorder.status, settings.status].sort(), [200, 412]);
    const final = (await get()).body.environment;
    if (reorder.status === 200) {
      assert.deepEqual(final.folders.map((f) => f.id), ['f-b', 'f-a']);
    } else {
      // reorder was rejected visibly (412), not silently overwritten
      assert.equal(reorder.body.environment.version, final.version);
    }
  });

  it('X48: saving a script response strips the static status, headers and body', async () => {
    const v = (await get()).body.environment.version;
    const r = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${v}"` },
      body: JSON.stringify({
        method: 'GET',
        path: '/script',
        responses: [
          {
            mode: 'script',
            statusCode: 418,
            headers: [{ key: 'X-Hidden', value: '1' }],
            body: 'hidden',
            script: {
              source: 'export default async function handler() { return { body: { from: "script" } }; }'
            }
          }
        ]
      })
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const route = r.body.routes.find((x) => x.path === '/script');
    const resp = route.responses[0];
    assert.equal(resp.statusCode, 200);
    assert.deepEqual(resp.headers, []);
    assert.equal(resp.body, '');
  });

  it('X17: settings/route saves mid-replay keep the session (A5 hot-swap)', async () => {
    const cassette = {
      version: 1,
      interactions: [1, 2].map((n) => ({
        id: `t${n}`,
        sequence: n,
        state_required: '',
        state_next: '',
        recordedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/rec', headers: {}, body_hash: 'empty' },
        response: { status: 200, headers: { 'content-type': ['text/plain'] }, body: `r${n}`, bodyEncoding: 'utf8' }
      }))
    };
    let r = await json(url(`/api/environments/${envId}/cassette`), {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ cassette })
    });
    assert.equal(r.status, 200);
    let v = (await get()).body.environment.version;
    r = await put({ trafficMode: 'replay' }, `"${v}"`);
    assert.equal(r.status, 200);
    r = await json(url(`/api/environments/${envId}/start`), { method: 'POST', headers: auth });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    let res = await fetch(`http://127.0.0.1:${ENV_PORT}/rec`);
    assert.equal(await res.text(), 'r1');
    const epoch = res.headers.get('x-mockora-session');

    v = (await get()).body.environment.version;
    r = await put({ latencyMs: 0, folders: [{ id: 'f-z', name: 'Z', sortOrder: 0 }] }, `"${v}"`);
    assert.equal(r.status, 200);
    res = await fetch(`http://127.0.0.1:${ENV_PORT}/rec`);
    assert.equal(res.headers.get('x-mockora-session'), epoch);
    assert.equal(await res.text(), 'r2');

    // The script route added earlier is live without a restart
    res = await fetch(`http://127.0.0.1:${ENV_PORT}/script`);
    assert.deepEqual(await res.json(), { from: 'script' });

    // X26: a mode change is an SS-2 event
    v = (await get()).body.environment.version;
    r = await put({ trafficMode: 'mock' }, `"${v}"`);
    assert.equal(r.status, 200);
    v = r.body.environment.version;
    r = await put({ trafficMode: 'replay' }, `"${v}"`);
    res = await fetch(`http://127.0.0.1:${ENV_PORT}/rec`);
    assert.notEqual(res.headers.get('x-mockora-session'), epoch);
    assert.equal(await res.text(), 'r1');

    await json(url(`/api/environments/${envId}/stop`), { method: 'POST', headers: auth });
  });
  it('FD-7: a folder-only reorder mid-replay keeps the replay session (SS-1)', async () => {
    const cassette = {
      version: 1,
      interactions: [1, 2, 3].map((n) => ({
        id: `fd${n}`,
        sequence: n,
        state_required: '',
        state_next: '',
        recordedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/fd7', headers: {}, body_hash: 'empty' },
        response: { status: 200, headers: { 'content-type': ['text/plain'] }, body: `f${n}`, bodyEncoding: 'utf8' }
      }))
    };
    let r = await json(url(`/api/environments/${envId}/cassette`), {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ cassette })
    });
    assert.equal(r.status, 200);
    let v = (await get()).body.environment.version;
    r = await put(
      {
        trafficMode: 'replay',
        folders: [
          { id: 'fd-a', name: 'A', sortOrder: 0 },
          { id: 'fd-b', name: 'B', sortOrder: 1 }
        ]
      },
      `"${v}"`
    );
    assert.equal(r.status, 200);
    r = await json(url(`/api/environments/${envId}/start`), { method: 'POST', headers: auth });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    let res = await fetch(`http://127.0.0.1:${ENV_PORT}/fd7`);
    assert.equal(await res.text(), 'f1');
    const epoch = res.headers.get('x-mockora-session');
    assert.ok(epoch);

    // the Studio reorder sends only `folders`, with If-Match
    v = (await get()).body.environment.version;
    r = await put(
      {
        folders: [
          { id: 'fd-b', name: 'B', sortOrder: 0 },
          { id: 'fd-a', name: 'A', sortOrder: 1 }
        ]
      },
      `"${v}"`
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.environment.folders.map((f) => f.id), ['fd-b', 'fd-a']);

    res = await fetch(`http://127.0.0.1:${ENV_PORT}/fd7`);
    assert.equal(res.headers.get('x-mockora-session'), epoch, 'same replay session');
    assert.equal(await res.text(), 'f2', 'occurrence counter kept');

    // a stale reorder (old version) is a 412 and does not touch the session either
    r = await put({ folders: [{ id: 'fd-a', name: 'A', sortOrder: 0 }] }, `"${v}"`);
    assert.equal(r.status, 412);
    res = await fetch(`http://127.0.0.1:${ENV_PORT}/fd7`);
    assert.equal(res.headers.get('x-mockora-session'), epoch);
    assert.equal(await res.text(), 'f3');

    await json(url(`/api/environments/${envId}/stop`), { method: 'POST', headers: auth });
  });

  it('D-1 (file mode): route/data/callback writes are versioned; concurrent route PUTs give 200 + 412', async () => {
    let v = (await get()).body.environment.version;
    let r = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ method: 'GET', path: '/d1-a' })
    });
    assert.equal(r.status, 428);
    r = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${v}"` },
      body: JSON.stringify({ method: 'GET', path: '/d1-a' })
    });
    assert.equal(r.status, 201);
    r = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': r.headers.get('etag') },
      body: JSON.stringify({ method: 'GET', path: '/d1-b' })
    });
    assert.equal(r.status, 201);
    v = r.body.version;
    const a = r.body.routes.find((x) => x.path === '/d1-a');
    const b = r.body.routes.find((x) => x.path === '/d1-b');
    const [x, y] = await Promise.all([
      json(url(`/api/environments/${envId}/routes/${a.id}`), {
        method: 'PUT',
        headers: { ...auth, 'If-Match': `"${v}"` },
        body: JSON.stringify({ ...a, path: '/d1-a1' })
      }),
      json(url(`/api/environments/${envId}/routes/${b.id}`), {
        method: 'PUT',
        headers: { ...auth, 'If-Match': `"${v}"` },
        body: JSON.stringify({ ...b, path: '/d1-b2' })
      })
    ]);
    assert.deepEqual([x.status, y.status].sort(), [200, 412]);
    const loser = x.status === 412 ? x : y;
    assert.equal(loser.body.version, v + 1);
    r = await json(url(`/api/environments/${envId}/routes/${b.id}`), {
      method: 'DELETE',
      headers: auth
    });
    assert.equal(r.status, 428);
    for (const [path, body] of [
      ['data', []],
      ['callbacks', []]
    ]) {
      r = await json(url(`/api/environments/${envId}/${path}`), {
        method: 'PUT',
        headers: { ...auth, 'If-Match': `"${v}"` },
        body: JSON.stringify(body)
      });
      assert.equal(r.status, 412, path);
      r = await json(url(`/api/environments/${envId}/${path}`), {
        method: 'PUT',
        headers: { ...auth, 'If-Match': r.headers.get('etag') },
        body: JSON.stringify(body)
      });
      assert.equal(r.status, 200, path);
    }
  });
  it('D-5: If-Match: * matches any current version (RFC 9110); lists are 400', async () => {
    const before = (await get()).body.environment.version;
    let r = await put({ latencyMs: 1 }, '*');
    assert.equal(r.status, 200);
    assert.equal(r.body.environment.version, before + 1);
    r = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': '*' },
      body: JSON.stringify({ method: 'GET', path: '/star' })
    });
    assert.equal(r.status, 201);
    r = await put({ latencyMs: 0 }, '"1", "2"');
    assert.equal(r.status, 400);
    r = await json(url('/api/environments/does-not-exist'), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': '*' },
      body: JSON.stringify({ name: 'nope' })
    });
    assert.equal(r.status, 404);
  });

  it('D-4: a port change restarts the mock and surfaces the new session; other saves keep it', async () => {
    let v = (await get()).body.environment.version;
    let r = await put({ trafficMode: 'replay', port: ENV_PORT }, `"${v}"`);
    assert.equal(r.status, 200);
    r = await json(url(`/api/environments/${envId}/start`), { method: 'POST', headers: auth });
    assert.equal(r.status, 200);
    const epoch0 = r.body.sessionEpoch;
    assert.ok(epoch0);
    let res = await fetch(`http://127.0.0.1:${ENV_PORT}/whatever`);
    assert.equal(res.headers.get('x-mockora-session'), epoch0);
    await res.arrayBuffer();

    // hot-swap: same session, runtime says so
    v = (await get()).body.environment.version;
    r = await put({ latencyMs: 2 }, `"${v}"`);
    assert.equal(r.status, 200);
    assert.deepEqual(
      { restarted: r.body.runtime.restarted, sessionReset: r.body.runtime.sessionReset },
      { restarted: false, sessionReset: false }
    );
    assert.equal(r.body.runtime.sessionEpoch, epoch0);
    assert.equal(r.headers.get('x-mockora-session'), epoch0);

    // listen-config change: restart + new epoch, in the body, the header and on the wire
    v = r.body.environment.version;
    const NEW_PORT = ENV_PORT + 7;
    r = await put({ port: NEW_PORT }, `"${v}"`);
    assert.equal(r.status, 200);
    assert.equal(r.body.runtime.restarted, true);
    assert.equal(r.body.runtime.sessionReset, true);
    assert.equal(r.body.runtime.reason, 'listen_config_changed');
    assert.equal(r.body.runtime.previousEpoch, epoch0);
    const epoch1 = r.body.runtime.sessionEpoch;
    assert.ok(epoch1 && epoch1 !== epoch0);
    assert.equal(r.headers.get('x-mockora-session'), epoch1);
    assert.equal(r.body.status.sessionEpoch, epoch1);
    res = await fetch(`http://127.0.0.1:${NEW_PORT}/whatever`);
    assert.equal(res.headers.get('x-mockora-session'), epoch1);
    await res.arrayBuffer();

    // back to the original port and mock mode for the rest of the suite
    r = await put({ port: ENV_PORT, trafficMode: 'mock' }, r.headers.get('etag'));
    assert.equal(r.status, 200);
    assert.equal(r.body.runtime.restarted, true);
    await json(url(`/api/environments/${envId}/stop`), { method: 'POST', headers: auth });
  });

  it('D-3: workspace reorder needs If-Match on envOrderVersion and bumps moved env versions', async () => {
    const list = await json(url('/api/environments'), { headers: auth });
    const ws = list.body.workspaces[0];
    const orderV = ws.envOrderVersion ?? 1;
    const second = await json(url('/api/environments'), {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Second', port: ENV_PORT + 9, hostname: '127.0.0.1', workspaceId: ws.id })
    });
    const ids = (await json(url(`/api/environments?workspaceId=${ws.id}`), { headers: auth })).body.environments.map((e) => e.id);
    const reorder = (order, ifMatch) =>
      json(url(`/api/workspaces/${ws.id}/environments/reorder`), {
        method: 'PUT',
        headers: { ...auth, ...(ifMatch !== undefined ? { 'If-Match': ifMatch } : {}) },
        body: JSON.stringify({ orderedIds: order })
      });
    const reversed = [...ids].reverse();
    let r = await reorder(reversed);
    assert.equal(r.status, 428);
    const versionsBefore = new Map(
      (await json(url('/api/environments'), { headers: auth })).body.environments.map((e) => [e.id, e.version])
    );
    r = await reorder(reversed, `"${orderV}"`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.envOrderVersion, orderV + 1);
    assert.equal(r.headers.get('etag'), `"${orderV + 1}"`);
    assert.deepEqual(r.body.environments.map((e) => e.id), reversed);
    for (const e of r.body.environments) {
      assert.equal(e.version, versionsBefore.get(e.id) + 1, `${e.name} version bumped`);
    }
    // a stale settings save on a moved env is now a 412, not a silent overwrite
    const stale = await json(url(`/api/environments/${second.body.id}`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': `"${versionsBefore.get(second.body.id)}"` },
      body: JSON.stringify({ name: 'stale' })
    });
    assert.equal(stale.status, 412);
    // the other tab's reorder with the old order version is rejected
    r = await reorder(ids, `"${orderV}"`);
    assert.equal(r.status, 412);
    assert.equal(r.body.envOrderVersion, orderV + 1);
    assert.deepEqual(r.body.environments.map((e) => e.id), reversed);
    const after = await json(url('/api/environments'), { headers: auth });
    assert.equal(after.body.workspaces[0].envOrderVersion, orderV + 1);
    await json(url(`/api/environments/${second.body.id}`), { method: 'DELETE', headers: { ...auth, 'If-Match': '*' } });
  });
});
