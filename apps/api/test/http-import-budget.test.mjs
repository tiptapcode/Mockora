#!/usr/bin/env node
/**
 * B2 / M3 / L1: the OpenAPI import refuses oversized or broken specs with a
 * 400 (nothing saved), keeps /api/health fast while it works, and returns
 * its summary in the JSON body.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { json, postJson, startApi, testAdminKey } from './helpers.mjs';

const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

function dag(levels, width) {
  const schemas = { [`L${levels}`]: { type: 'string', minLength: 50 } };
  for (let l = levels - 1; l >= 0; l--) {
    const props = {};
    for (let i = 0; i < width; i++) props[`p${i}`] = { $ref: `#/components/schemas/L${l + 1}` };
    schemas[`L${l}`] = { type: 'object', properties: props };
  }
  const paths = {};
  // many operations, so a server that only budgets per body would still run long
  for (let i = 0; i < 40; i++) {
    paths[`/d${i}`] = { get: { responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/L0' } } } } } } };
  }
  return JSON.stringify({ openapi: '3.0.3', paths, components: { schemas } });
}

describe('OpenAPI import budget through the API', () => {
  let api;
  let envId;
  const url = (p) => `${api.base}${p}`;
  const routes = async () => (await json(url(`/api/environments/${envId}`), { headers: auth })).body.environment.routes.length;
  const importSpec = (source) => postJson(url(`/api/environments/${envId}/import/openapi`), auth, { source });

  before(async () => {
    api = await startApi({ port: 4505, env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY } });
    const created = await postJson(url('/api/environments'), auth, { name: 'Budget', port: 4515, hostname: '127.0.0.1' });
    envId = created.body.id;
  });
  after(async () => {
    await api?.stop();
  });

  it('L1: broken sources are 400 invalid_spec, never 500, and save nothing', async () => {
    const before = await routes();
    for (const source of ['{"openapi":', 'plain scalar', '', 'a: &a [1,2]\nb: [*a, *a, *zz]']) {
      const r = await importSpec(source);
      assert.equal(r.status, 400, `${JSON.stringify(source)} → ${r.status}`);
      assert.equal(r.body.reason, 'invalid_spec');
    }
    assert.equal(await routes(), before);
  });

  it('B2: a worst-case spec is 400 import_too_large, saves nothing, and /api/health stays fast meanwhile', async () => {
    const before = await routes();
    const pending = importSpec(dag(7, 10));
    const latencies = [];
    let done = false;
    pending.finally(() => {
      done = true;
    });
    while (!done) {
      const t = performance.now();
      const h = await fetch(url('/api/health'));
      assert.equal(h.status, 200);
      latencies.push(performance.now() - t);
      await new Promise((r) => setTimeout(r, 5));
    }
    const r = await pending;
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'import_too_large');
    assert.equal(await routes(), before);
    const worst = Math.max(0, ...latencies);
    assert.ok(worst < 500, `health took ${Math.round(worst)} ms during the import`);
  });

  it('U1: importing the same spec twice keeps the route count; replace refreshes in place', async () => {
    const spec = (v) =>
      JSON.stringify({
        openapi: '3.0.3',
        paths: {
          '/u1/items': { get: { responses: { '200': { content: { 'application/json': { example: { v } } } } } } },
          '/u1/items/{id}': { delete: { responses: { '204': { description: 'gone' } } } }
        }
      });
    const first = await importSpec(spec(1));
    assert.equal(first.status, 200);
    assert.equal(first.body.summary.routes, 2);
    const count = await routes();
    const again = await importSpec(spec(2));
    assert.equal(again.status, 200);
    assert.equal(again.body.summary.routes, 0);
    assert.deepEqual(again.body.summary.skipped.sort(), ['DELETE /u1/items/:id', 'GET /u1/items']);
    assert.equal(await routes(), count, 'idempotent');
    const before = first.body.environment.routes.find((r) => r.path === '/u1/items');
    const replaced = await postJson(url(`/api/environments/${envId}/import/openapi`), auth, { source: spec(3), replace: true });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.summary.replaced.length, 2);
    assert.equal(await routes(), count);
    const after = replaced.body.environment.routes.find((r) => r.path === '/u1/items');
    assert.equal(after.id, before.id, 'route id kept');
    assert.deepEqual(JSON.parse(after.responses[0].body), { v: 3 });
  });

  it('M3: a large placeholder summary comes back in the body', async () => {
    const paths = {};
    for (let i = 0; i < 25; i++) paths[`/${'p'.repeat(1500)}${i}`] = { get: { responses: { '200': { description: 'no body' } } } };
    const r = await importSpec(JSON.stringify({ openapi: '3.0.3', paths }));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-mockora-import-summary'), null);
    assert.equal(r.body.summary.routes, 25);
    assert.equal(r.body.summary.placeholders.length, 25);
    assert.equal(r.body.environment.id, envId);
  });
});
