import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  type BodyFormat
} from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

/**
 * BF-5: bodyFormat is editor metadata. The runtime sends the static body
 * byte-for-byte (pretty-printed JSON stays pretty, key order kept) and the
 * user's own Content-Type, whatever the format says.
 */
const CASES: Array<{ path: string; format: BodyFormat; contentType?: string; body: string }> = [
  {
    path: '/json',
    format: 'json',
    contentType: 'application/json',
    body: '{\n    "z": 1,\n    "a": [ 1, 2 ],\n    "big": 12345678901234567890\n}\n'
  },
  { path: '/xml', format: 'xml', contentType: 'application/xml', body: '<a>\n\t<b x="1">t</b>\n</a>' },
  { path: '/html', format: 'html', contentType: 'text/html', body: '<!doctype html>\n<p>Hi <b>there</b></p>' },
  { path: '/yaml', format: 'yaml', contentType: 'application/yaml', body: 'a: 1\nlist:\n  - x\n' },
  { path: '/js', format: 'javascript', contentType: 'application/javascript', body: 'window.x = 1;\n' },
  // format and Content-Type disagree: the user's header wins, body unchanged
  { path: '/mismatch', format: 'xml', contentType: 'application/json', body: '{ "kept": "as typed" }' },
  { path: '/raw', format: 'raw', contentType: 'text/plain', body: '  leading and trailing  \n' }
];

describe('HT-1: disabled headers are saved but never sent', () => {
  let port = 0;
  let server: MockServer;
  before(async () => {
    port = await freePort();
    server = new MockServer(
      createDefaultEnvironment({
        name: 'Headers',
        port,
        hostname: '127.0.0.1',
        headers: [
          { key: 'X-Env-On', value: '1' },
          { key: 'X-Env-Off', value: '1', enabled: false }
        ],
        routes: [
          createDefaultRoute({
            method: 'GET',
            path: '/h',
            responses: [
              createDefaultResponse({
                headers: [
                  { key: 'Content-Type', value: 'application/xml', enabled: false },
                  { key: 'Content-Type', value: 'text/plain', description: 'the live one' },
                  { key: 'X-On', value: 'yes' },
                  { key: 'X-Off', value: 'no', enabled: false }
                ],
                body: 'hi'
              })
            ]
          })
        ]
      })
    );
    await server.start();
  });
  after(async () => {
    await server.stop();
  });

  it('only enabled response and environment headers go out', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/h`);
    assert.equal(await res.text(), 'hi');
    assert.equal(res.headers.get('x-on'), 'yes');
    assert.equal(res.headers.get('x-off'), null);
    assert.equal(res.headers.get('x-env-on'), '1');
    assert.equal(res.headers.get('x-env-off'), null);
    assert.equal(res.headers.get('content-type')?.split(';')[0], 'text/plain');
  });
});

describe('BF-5: static body is served unchanged whatever the bodyFormat', () => {
  let port = 0;
  let server: MockServer;

  before(async () => {
    port = await freePort();
    const env = createDefaultEnvironment({
      name: 'Body format',
      port,
      hostname: '127.0.0.1',
      routes: CASES.map((c) =>
        createDefaultRoute({
          method: 'GET',
          path: c.path,
          responses: [
            createDefaultResponse({
              bodyFormat: c.format,
              headers: c.contentType ? [{ key: 'Content-Type', value: c.contentType }] : [],
              body: c.body
            })
          ]
        })
      )
    });
    server = new MockServer(env);
    await server.start();
  });

  after(async () => {
    await server.stop();
  });

  for (const c of CASES) {
    it(`${c.format} at ${c.path}: same bytes, user's Content-Type`, async () => {
      const res = await fetch(`http://127.0.0.1:${port}${c.path}`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), c.body);
      const ct = res.headers.get('content-type') ?? '';
      assert.equal(ct.split(';')[0], c.contentType);
    });
  }

  it('JSON bodies are still parsed for the request log', async () => {
    await fetch(`http://127.0.0.1:${port}/json`);
    const log = server.getLogs().find((l) => l.path === '/json');
    assert.ok(log);
    assert.equal(typeof log.responseBody, 'object');
  });
});

describe('M4 / L14-L17: header sending', () => {
  let port = 0;
  let server: MockServer;
  const url = (p: string) => `http://127.0.0.1:${port}${p}`;
  before(async () => {
    port = await freePort();
    const route = (path: string, headers: { key: string; value: string }[], extra: Record<string, unknown> = {}) =>
      createDefaultRoute({ method: 'GET', path, responses: [createDefaultResponse({ headers, body: '{"ok":true}', ...extra })] });
    server = new MockServer(
      createDefaultEnvironment({
        name: 'Header sending',
        port,
        hostname: '127.0.0.1',
        routes: [
          route('/bad-key', [{ key: 'Bad Key', value: 'x' }]),
          route('/bad-value', [{ key: 'X-Mark', value: 'ok \u2713 done' }]),
          route('/multi', [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Set-Cookie', value: 'a=1' },
            { key: 'Set-Cookie', value: 'b=2' },
            { key: 'X-Dup', value: '1' },
            { key: 'X-Dup', value: '2' }
          ]),
          route('/json-noct', [], { bodyFormat: 'json' }),
          route('/octet', [{ key: 'Content-Type', value: 'application/octet-stream' }])
        ]
      })
    );
    await server.start();
  });
  after(async () => {
    await server.stop();
  });

  it('M4: an unsendable header gives a logged JSON 500, not the HTML error page', async () => {
    for (const p of ['/bad-key', '/bad-value']) {
      const res = await fetch(url(p));
      assert.equal(res.status, 500, p);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      const body = (await res.json()) as { reason: string };
      assert.equal(body.reason, 'invalid_header');
      const log = server.getLogs().find((l) => l.path === p);
      assert.ok(log, `${p} is in the traffic log`);
      assert.equal(log!.statusCode, 500);
    }
  });

  it('L14 / L15: Set-Cookie and duplicate rows go out as separate values', async () => {
    const res = await fetch(url('/multi'));
    assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2']);
    assert.equal(res.headers.get('x-dup'), '1, 2');
  });

  it('L16 / L17: json format implies application/json; a configured type is sent unchanged', async () => {
    assert.equal((await fetch(url('/json-noct'))).headers.get('content-type'), 'application/json');
    assert.equal((await fetch(url('/octet'))).headers.get('content-type'), 'application/octet-stream');
  });
});

describe('decision 8: a base path without a leading slash still serves', () => {
  it('endpointPrefix "api/v1/" serves /api/v1/ping', async () => {
    const port = await freePort();
    const env = createDefaultEnvironment({
      name: 'Prefix',
      port,
      hostname: '127.0.0.1',
      routes: [createDefaultRoute({ method: 'GET', path: '/ping', responses: [createDefaultResponse({ body: 'pong' })] })]
    });
    const server = new MockServer({ ...env, endpointPrefix: 'api/v1/' });
    await server.start();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/ping`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'pong');
    } finally {
      await server.stop();
    }
  });
});
