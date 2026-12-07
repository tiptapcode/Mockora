import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createDefaultEnvironment } from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

/** A4 in server mode: env token before any upstream fetch; deny-by-default egress. */
/** Generated per run, never a committed literal. */
const GOOD_TOKEN = `mke_${randomUUID()}`;

describe('MockServer server mode (A4)', () => {
  let upstream: Server;
  let upstreamHits = 0;
  let upstreamPort = 0;
  let server: MockServer;
  let port = 0;
  let allowHosts: string[] = [];

  before(async () => {
    port = await freePort();
    upstream = createServer((req, res) => {
      upstreamHits += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, auth: req.headers.authorization ?? null, envToken: req.headers['x-mockora-env-token'] ?? null }));
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    upstreamPort = (upstream.address() as AddressInfo).port;
    server = new MockServer(
      createDefaultEnvironment({
        id: 'env-server-mode',
        port,
        hostname: '127.0.0.1',
        trafficMode: 'record',
        cassetteTargetBaseUrl: `http://upstream.test:${upstreamPort}`
      }),
      {
        serverMode: true,
        verifyEnvToken: (t) => t === GOOD_TOKEN,
        egressPolicy: () => ({ enforce: true, allowHosts, allowPrivate: false }),
        lookup: async () => [{ address: '127.0.0.1', family: 4 }]
      }
    );
    await server.start();
  });
  after(async () => {
    await server.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('X37: no token returns 401 and nothing is fetched', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/orders`);
    assert.equal(res.status, 401);
    assert.equal(upstreamHits, 0);
  });

  it('X37: wrong token returns 403 and nothing is fetched', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/orders`, {
      headers: { 'X-Mockora-Env-Token': `mke_${randomUUID()}` }
    });
    assert.equal(res.status, 403);
    assert.equal(upstreamHits, 0);
  });

  it('X38: valid token but empty allow-list is denied before fetching', async () => {
    allowHosts = [];
    const res = await fetch(`http://127.0.0.1:${port}/v1/orders`, {
      headers: { 'X-Mockora-Env-Token': GOOD_TOKEN }
    });
    assert.equal(res.status, 403);
    assert.equal(upstreamHits, 0);
  });

  it('X19: allow-listed host resolving to a private address is blocked', async () => {
    allowHosts = ['upstream.test'];
    const res = await fetch(`http://127.0.0.1:${port}/v1/orders`, {
      headers: { 'X-Mockora-Env-Token': GOOD_TOKEN }
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /private|metadata/);
    assert.equal(upstreamHits, 0);
  });
});
