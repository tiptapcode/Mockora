import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { describe, it } from 'node:test';
import { createDefaultEnvironment, createDefaultResponse, createDefaultRoute } from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

/** N-5: a self-fenced owner answers in-flight requests with HTTP 503, never a TCP reset. */

function get(port: number, p: string) {
  return new Promise<{ status: number; retryAfter?: string; body: string } | { error: string }>((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode!,
          retryAfter: res.headers['retry-after'] as string | undefined,
          body: Buffer.concat(chunks).toString()
        })
      );
      res.on('error', (e) => resolve({ error: e.message }));
    });
    req.on('error', (e) => resolve({ error: (e as NodeJS.ErrnoException).code ?? e.message }));
    req.end();
  });
}

describe('N-5: fenced stop', () => {
  it('in-flight requests get 503 + Retry-After: 2 (not_owner); a plain stop is unchanged', async () => {
    const port = await freePort();
    const slow = createDefaultRoute({ method: 'GET', path: '/slow' });
    slow.responses = [createDefaultResponse({ isDefault: true, body: 'late', latencyMs: 1_500 })];
    const s = new MockServer(
      createDefaultEnvironment({ id: 'env-n5', port, hostname: '127.0.0.1', cors: false, routes: [slow] }),
      {}
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    process.on('uncaughtException', onUnhandled);
    await s.start();
    try {
      const inflight = [get(port, '/slow'), get(port, '/slow')];
      for (let i = 0; i < 50 && s.inflightCount < 2; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(s.inflightCount, 2);
      const t0 = Date.now();
      await s.stop({ fenced: true, drainMs: 500 });
      const results = await Promise.all(inflight);
      for (const r of results) {
        assert.ok(!('error' in r), `HTTP answer, not a reset: ${JSON.stringify(r)}`);
        if ('status' in r) {
          assert.equal(r.status, 503);
          assert.equal(r.retryAfter, '2');
          assert.equal(JSON.parse(r.body).reason, 'not_owner');
        }
      }
      assert.ok(Date.now() - t0 < 1_400, 'did not wait for the slow handler');
      // the swallowed handler finishing later must not throw
      await new Promise((r) => setTimeout(r, 1_700));
      assert.deepEqual(unhandled, []);
      assert.equal(s.isRunning, false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      process.off('uncaughtException', onUnhandled);
      if (s.isRunning) await s.stop();
    }
  });
  it('SS-3: idle keep-alive connections are closed cleanly (FIN, not RST); the port is released at once', async () => {
    const port = await freePort();
    const s = new MockServer(
      createDefaultEnvironment({
        id: 'env-ss3',
        port,
        hostname: '127.0.0.1',
        cors: false,
        routes: [createDefaultRoute({ method: 'GET', path: '/ok' })]
      }),
      {}
    );
    await s.start();
    // a raw keep-alive client that has finished one request and is now idle
    const sock = connect(port, '127.0.0.1');
    const events: string[] = [];
    sock.on('end', () => events.push('end'));
    sock.on('error', (e) => events.push(`error:${(e as NodeJS.ErrnoException).code}`));
    let buf = '';
    sock.on('data', (d) => (buf += d.toString()));
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write('GET /ok HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n');
    for (let i = 0; i < 50 && !/\r\n\r\n/.test(buf); i++) await new Promise((r) => setTimeout(r, 10));
    assert.match(buf, /^HTTP\/1\.1 200/);
    await s.stop({ fenced: true, drainMs: 200 });
    for (let i = 0; i < 50 && !events.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(events, ['end'], 'closed with FIN, no reset');
    sock.destroy();
    // the listener is gone: a new owner can bind the same port immediately
    const again = new MockServer(
      createDefaultEnvironment({ id: 'env-ss3b', port, hostname: '127.0.0.1', cors: false }),
      {}
    );
    await again.start();
    await again.stop();
  });
});
