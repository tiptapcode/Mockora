import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createDefaultEnvironment, type CassetteInteraction, type RequestLogEntry } from '@mockora/shared';
import { redactCapturedHeaders, redactQueryParamsIn } from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

// F2: every secret below is generated per run, never a literal in the repo
const rand = (label: string) => `${label}_${randomBytes(12).toString('hex')}`;
const BEARER = rand('bt');
const COOKIE = rand('ck');
const API_KEY = rand('ak');
const ENV_TOKEN = rand('et');
const EXTRA = rand('xh');
const QUERY_TOKEN = rand('qt');
const SET_COOKIE = rand('sc');
const RESP_KEY = rand('rk');

function get(port: number, path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('F2: secrets are redacted when traffic is captured', () => {
  let upstream: Server;
  let server: MockServer;
  let port = 0;
  const events: RequestLogEntry[] = [];
  const appended: CassetteInteraction[] = [];
  const secrets = [BEARER, COOKIE, API_KEY, ENV_TOKEN, EXTRA, QUERY_TOKEN, SET_COOKIE, RESP_KEY];

  before(async () => {
    upstream = createServer((_req, res) => {
      res.setHeader('set-cookie', [`sid=${SET_COOKIE}; HttpOnly`]);
      res.setHeader('x-api-key', RESP_KEY);
      res.setHeader('x-custom-secret', EXTRA);
      res.setHeader('content-type', 'text/plain');
      res.end('ok');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    port = await freePort();
    server = new MockServer(
      createDefaultEnvironment({
        id: `env-f2-${port}`,
        port,
        hostname: '127.0.0.1',
        cors: false,
        trafficMode: 'record',
        cassetteTargetBaseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
      }),
      {
        cassetteSink: { append: async (i) => void appended.push(i) },
        redaction: { requestHeaders: ['x-team-secret'], responseHeaders: ['x-custom-secret'] }
      }
    );
    server.onLog((e) => events.push(e));
    await server.start();
    const status = await get(port, `/thing?token=${QUERY_TOKEN}&keep=1`, {
      authorization: `Bearer ${BEARER}`,
      cookie: `sid=${COOKIE}`,
      'x-api-key': API_KEY,
      'x-mockora-env-token': ENV_TOKEN,
      'x-team-secret': EXTRA,
      'x-request-id': 'req-1'
    });
    assert.equal(status, 200);
  });

  after(async () => {
    await server.stop().catch(() => undefined);
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('the stored log, the listener event (SSE source), the cassette and the journal carry no secret', async () => {
    await server.flushCassette?.().catch(() => undefined);
    const stored = JSON.stringify(server.getLogs());
    const sent = JSON.stringify(events);
    const cassette = JSON.stringify([server.getCassette(), appended]);
    const journal = JSON.stringify(server.listRequests({ limit: 50 }));
    for (const [name, text] of Object.entries({ stored, sent, cassette, journal })) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `${name} must not contain ${secret.slice(0, 4)}…`);
    }
    assert.ok(events.length >= 1, 'a log event was emitted');
    assert.ok(appended.length >= 1, 'an interaction was recorded');
  });

  it('keeps the scheme and the harmless parts', () => {
    const [entry] = server.getLogs();
    assert.ok(entry);
    assert.equal(entry.requestHeaders.authorization, 'Bearer [redacted]');
    assert.equal(entry.requestHeaders.cookie, '[redacted]');
    assert.equal(entry.requestHeaders['x-api-key'], '[redacted]');
    assert.equal(entry.requestHeaders['x-team-secret'], '[redacted]');
    assert.equal(entry.requestHeaders['x-request-id'], 'req-1');
    assert.match(entry.path, /keep=1/);
    assert.match(entry.path, /token=\[redacted\]/);
    assert.deepEqual(entry.requestQuery, { token: '[redacted]', keep: '1' });
  });
});

describe('F2: capture helpers', () => {
  it('redactCapturedHeaders keeps the scheme, handles arrays and extras, is idempotent', () => {
    const once = redactCapturedHeaders(
      { Authorization: `Basic ${BEARER}`, 'Proxy-Authorization': `Bearer ${BEARER}`, 'Set-Cookie': [`a=${COOKIE}`, `b=${COOKIE}`], 'X-Mine': EXTRA, Accept: 'x', 'X-Num': 5 },
      ['x-mine']
    );
    assert.deepEqual(once, {
      Authorization: 'Basic [redacted]',
      'Proxy-Authorization': 'Bearer [redacted]',
      'Set-Cookie': ['[redacted]', '[redacted]'],
      'X-Mine': '[redacted]',
      Accept: 'x',
      'X-Num': 5
    });
    assert.deepEqual(redactCapturedHeaders(once, ['x-mine']), once);
    assert.deepEqual(redactCapturedHeaders({ authorization: BEARER }), { authorization: '[redacted]' });
  });

  it('redactQueryParamsIn blanks only the named parameters', () => {
    assert.equal(redactQueryParamsIn(`/a?x=1&Token=${QUERY_TOKEN}&y=2`, ['token']), '/a?x=1&Token=[redacted]&y=2');
    assert.equal(redactQueryParamsIn('/a', ['token']), '/a');
  });
});

describe('response header values are sent literally (templates render in bodies only)', () => {
  it("a header value of {{queryParam 'x'}} is not rendered, the body's is", async () => {
    const { createDefaultRoute, createDefaultResponse } = await import('@mockora/shared');
    const p = await freePort();
    const server = new MockServer(
      createDefaultEnvironment({
        id: `env-hdr-${p}`,
        port: p,
        hostname: '127.0.0.1',
        cors: false,
        routes: [
          createDefaultRoute({
            method: 'GET',
            path: '/t',
            responses: [
              createDefaultResponse({
                headers: [{ key: 'X-Echo', value: "{{queryParam 'x'}}", enabled: true }],
                body: "{{queryParam 'x'}}"
              })
            ]
          })
        ]
      })
    );
    await server.start();
    try {
      const res = await fetch(`http://127.0.0.1:${p}/t?x=hello`);
      assert.equal(res.headers.get('x-echo'), "{{queryParam 'x'}}");
      assert.equal(await res.text(), 'hello');
    } finally {
      await server.stop();
    }
  });
});
