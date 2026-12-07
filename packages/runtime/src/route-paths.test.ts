import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createDefaultEnvironment, createDefaultResponse, createDefaultRoute, routePathProblem } from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { checkRoutePath } from './route-path-check.js';
import { importOpenApiWithSummary } from './openapi.js';
import { freePort } from './free-port.test-util.js';

const route = (method: string, path: string, body: string) =>
  createDefaultRoute({ method: method as 'GET', path, responses: [createDefaultResponse({ body })] });

describe('RP-1 custom-verb paths in the mock server', () => {
  let port = 0;
  let server: MockServer;

  before(async () => {
    port = await freePort();
    server = new MockServer(
      createDefaultEnvironment({
        name: 'rp1',
        port,
        hostname: '127.0.0.1',
        routes: [
          route('POST', '/v1/accounts/:accountId/widgets/:widgetId:archive', `{"verb":"archive","key":"{{urlParam 'widgetId'}}"}`),
          route('POST', '/v1/accounts/:accountId/widgets/:widgetId:restore', '{"verb":"restore"}'),
          route('GET', '/v1/items:batchGet', '{"batch":true}'),
          route('GET', '/v1/*name:get', '{"resource":true}'),
          route('GET', '/odd/(x)/a+b/c!', '{"odd":true}'),
          // never valid: two params with nothing between them
          route('GET', '/bad/{a}{b}', '{}'),
          route('GET', '/health', '{"ok":true}')
        ]
      })
    );
    await server.start();
  });

  after(async () => {
    await server.stop();
  });

  const call = async (method: string, path: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
    return { status: res.status, body: await res.text() };
  };

  it('starts even with an invalid route, and reports it', async () => {
    assert.deepEqual(server.skippedRoutes.map((r) => [r.path, r.reason]), [['/bad/{a}{b}', 'invalid_route_path']]);
    assert.equal((await call('GET', '/health')).status, 200);
  });

  it('serves custom verbs after params (:archive vs :restore)', async () => {
    const d = await call('POST', '/v1/accounts/me/widgets/w1:archive');
    assert.equal(d.status, 200);
    assert.deepEqual(JSON.parse(d.body), { verb: 'archive', key: 'w1' });
    const e = await call('POST', '/v1/accounts/me/widgets/w1:restore');
    assert.deepEqual(JSON.parse(e.body), { verb: 'restore' });
  });

  it('serves :batchGet, resource-name wildcards and escaped text', async () => {
    assert.equal((await call('GET', '/v1/items:batchGet')).status, 200);
    assert.equal((await call('GET', '/v1/projects/p1/locations/l1:get')).status, 200);
    assert.equal((await call('GET', '/odd/(x)/a+b/c!')).status, 200);
  });
});

describe('RP-1 import of a custom-verb spec', () => {
  it('refuses a spec path that can never be a route, naming it', () => {
    const spec = JSON.stringify({ openapi: '3.0.0', info: { title: 'g', version: '1' }, paths: { '/x/{a}{b}': { get: { responses: { 200: { description: 'ok' } } } } } });
    assert.throws(() => importOpenApiWithSummary(spec, createDefaultEnvironment({ name: 'g' })), (err: Error & { code?: string; path?: string }) => err.code === 'invalid_route_path' && err.path === '/x/{a}{b}');
  });
});

describe('RP-1 fuzz: special characters never break the router', () => {
  const chars: string[] = [];
  for (let c = 0x20; c < 0x7f; c++) chars.push(String.fromCharCode(c));
  chars.push('é', '✓', '\u0000', '\t');
  const shapes = (c: string) => [`/a${c}b`, `/${c}`, `/:id${c}x`, `/x/${c}${c}`, `/:id${c}`, `/${c}:id`, `/{id}${c}v`];

  it('every path is either valid for the router or refused with a message (never a throw)', () => {
    let valid = 0;
    for (const c of chars) {
      for (const p of shapes(c)) {
        const shared = routePathProblem(p);
        const router = checkRoutePath(p);
        // the shared check is the editor's; the router check is authoritative and must agree on "valid"
        if (shared === null) assert.equal(router, null, `router refused ${JSON.stringify(p)}: ${router}`);
        else assert.notEqual(router, null, `router accepted ${JSON.stringify(p)} the editor refused`);
        if (router === null) valid++;
      }
    }
    assert.ok(valid > chars.length * 3);
  });

  it('a mock with every fuzzed path starts, and serves the literal ones', async () => {
    const port = await freePort();
    const routes = [];
    const literal: string[] = [];
    for (const c of chars) {
      for (const p of shapes(c)) routes.push(route('GET', p, '{"hit":true}'));
      // characters a URL path carries unencoded
      if (/[()!+*[\]:$@,;=~'|^]/.test(c)) literal.push(`/lit/a${c}b`);
    }
    // literal routes first: the fuzzed "/*" is a catch-all
    routes.unshift(...literal.map((p) => route('GET', p, '{"lit":true}')));
    const server = new MockServer(createDefaultEnvironment({ name: 'fuzz', port, hostname: '127.0.0.1', routes }));
    await server.start();
    try {
      for (const s of server.skippedRoutes) assert.notEqual(routePathProblem(s.path), null, `skipped a valid path ${s.path}`);
      for (const p of literal) {
        const res = await fetch(`http://127.0.0.1:${port}${p}`);
        assert.equal(res.status, 200, p);
        assert.deepEqual(await res.json(), { lit: true }, p);
      }
    } finally {
      await server.stop();
    }
  });
});
