import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createEmptyCassette,
  type CassetteDocument,
  type CassetteInteraction,
  type EnvironmentDefinition
} from '@mockora/shared';
import { MockServer, type CassetteWarning } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10, 0x80]);

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };

function startUpstream(seen: Seen[]) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const url = new URL(req.url!, 'http://x');
      switch (url.pathname) {
        case '/png':
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(PNG);
          return;
        case '/gzip':
          res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
          res.end(gzipSync(Buffer.from('{"zipped":true}')));
          return;
        case '/weird':
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'x-custom' });
          res.end(Buffer.from([1, 2, 3, 250]));
          return;
        case '/bad-gzip':
          res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
          res.end(Buffer.from('not really gzip'));
          return;
        case '/cookies':
          res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; HttpOnly']);
          res.setHeader('content-type', 'text/plain');
          res.end('cookies');
          return;
        case '/redirect':
          res.writeHead(302, { location: '/elsewhere' });
          res.end();
          return;
        case '/missing':
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{"recorded":true}');
          return;
        case '/slow':
          return; // never answers (timeout test)
        case '/sse':
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: one\n\n');
          setTimeout(() => {
            res.write('data: two\n\n');
            res.end();
          }, 30);
          return;
        case '/seq':
          await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 40)));
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ n: url.searchParams.get('n') }));
          return;
        case '/echo':
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              b64: body.toString('base64'),
              ct: req.headers['content-type'] ?? null,
              len: req.headers['content-length'] ?? null,
              te: req.headers['transfer-encoding'] ?? null,
              hop: {
                connection: req.headers.connection ?? null,
                proxyAuth: req.headers['proxy-authorization'] ?? null,
                envToken: req.headers['x-mockora-env-token'] ?? null
              }
            })
          );
          return;
        case '/big':
          res.setHeader('content-type', 'text/plain');
          res.end('x'.repeat(64));
          return;
        default:
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ path: url.pathname, method: req.method }));
      }
    });
  });
  return new Promise<{ server: Server; port: number }>((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: (server.address() as AddressInfo).port })
    );
  });
}

function env(port: number, partial: Partial<EnvironmentDefinition>) {
  return createDefaultEnvironment({
    id: `env-rr-${port}`,
    port,
    hostname: '127.0.0.1',
    cors: false,
    ...partial
  });
}

/** Raw HTTP helper (no automatic decompression / redirects). */
function raw(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: Buffer; chunked?: boolean } = {}
) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; rawHeaders: string[]; body: Buffer }>(
    (resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              rawHeaders: res.rawHeaders,
              body: Buffer.concat(chunks)
            })
          );
        }
      );
      req.on('error', reject);
      if (opts.body) {
        if (opts.chunked) {
          req.write(opts.body.subarray(0, 3));
          setTimeout(() => {
            req.write(opts.body!.subarray(3));
            req.end();
          }, 10);
          return;
        }
        req.end(opts.body);
      } else req.end();
    }
  );
}

describe('RECORD then REPLAY (RF-*, A3, A8, SEC-3)', () => {
  const seen: Seen[] = [];
  let upstream: { server: Server; port: number };
  let recorder: MockServer;
  let recPort = 0;
  let replayPort = 0;
  const appended: CassetteInteraction[] = [];
  const warnings: CassetteWarning[] = [];

  before(async () => {
    recPort = await freePort();
    replayPort = await freePort();
    upstream = await startUpstream(seen);
    recorder = new MockServer(
      env(recPort, {
        trafficMode: 'record',
        cassetteTargetBaseUrl: `http://127.0.0.1:${upstream.port}`
      }),
      {
        upstreamTimeoutMs: 300,
        cassetteSink: {
          append: async (i) => {
            await new Promise((r) => setTimeout(r, 5));
            appended.push(i);
          }
        },
        onCassetteWarning: (w) => warnings.push(w)
      }
    );
    await recorder.start();
  });

  after(async () => {
    await recorder.stop().catch(() => undefined);
    await new Promise<void>((r) => upstream.server.close(() => r()));
  });

  it('X1: binary response forwarded byte-exact, stored base64', async () => {
    const r = await raw(recPort, '/png');
    assert.equal(r.status, 200);
    assert.ok(r.body.equals(PNG));
    assert.equal(r.headers['x-mockora-cassette'], 'recorded');
    assert.ok(r.headers['x-mockora-session']);
    const stored = recorder.getCassette().interactions.find((i) => i.request.path === '/png')!;
    assert.equal(stored.response.bodyEncoding, 'base64');
  });

  it('X2 / A8: gzip upstream is decoded; stored identity without content-encoding/length', async () => {
    const r = await raw(recPort, '/gzip');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(r.body.toString(), '{"zipped":true}');
    const stored = recorder.getCassette().interactions.find((i) => i.request.path === '/gzip')!;
    assert.equal(stored.response.body, '{"zipped":true}');
    assert.equal(stored.response.headers['content-encoding'], undefined);
    assert.equal(stored.response.headers['content-length'], undefined);
  });

  it('X43: unknown or corrupt encoding is stored raw (base64, rawEncoded) with original headers', async () => {
    for (const p of ['/weird', '/bad-gzip']) {
      const r = await raw(recPort, p);
      assert.equal(r.status, 200);
      const stored = recorder.getCassette().interactions.find((i) => i.request.path === p)!;
      assert.equal(stored.response.rawEncoded, true);
      assert.equal(stored.response.bodyEncoding, 'base64');
      assert.ok(stored.response.headers['content-encoding']);
    }
  });

  it('X3 / X20: multiple Set-Cookie forwarded to the client, stored as placeholders', async () => {
    const r = await raw(recPort, '/cookies', {
      headers: { authorization: 'Bearer live-secret', cookie: 'sid=abc' }
    });
    assert.deepEqual(r.headers['set-cookie'], ['a=1; Path=/', 'b=2; HttpOnly']);
    const stored = recorder.getCassette().interactions.find((i) => i.request.path === '/cookies')!;
    assert.deepEqual(stored.response.headers['set-cookie'], ['[REDACTED]', '[REDACTED]']);
    assert.equal(stored.request.headers.authorization, '[REDACTED]');
    assert.equal(stored.request.headers.cookie, '[REDACTED]');
    assert.ok(!JSON.stringify(stored).includes('live-secret'));
  });

  it('X4: upstream 302 is recorded as returned, not followed', async () => {
    const r = await raw(recPort, '/redirect');
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/elsewhere');
    assert.ok(!seen.some((s) => s.url === '/elsewhere'));
  });

  it('X5 / X6 / X7 / RF-5 / RF-6: request bytes arrive unchanged; hop-by-hop stripped', async () => {
    const big = Buffer.from('{"amount":12345678901234567890.123456789,"b":1}');
    let r = await raw(recPort, '/echo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        connection: 'keep-alive',
        'proxy-authorization': 'Basic x'
      },
      body: big
    });
    let echo = JSON.parse(r.body.toString());
    assert.ok(Buffer.from(echo.b64, 'base64').equals(big));
    assert.equal(echo.hop.proxyAuth, null);

    const form = Buffer.from('b=2&a=%20x');
    r = await raw(recPort, '/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form
    });
    echo = JSON.parse(r.body.toString());
    assert.ok(Buffer.from(echo.b64, 'base64').equals(form));

    const multipart = Buffer.from(
      '--B1\r\nContent-Disposition: form-data; name="f"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n\u0000\u0001\u0002\r\n--B1--\r\n',
      'latin1'
    );
    r = await raw(recPort, '/echo', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=B1' },
      body: multipart
    });
    echo = JSON.parse(r.body.toString());
    assert.ok(Buffer.from(echo.b64, 'base64').equals(multipart));

    // X7: chunked request without Content-Length
    const chunkedBody = Buffer.from('chunked-payload');
    r = await raw(recPort, '/echo', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' },
      body: chunkedBody,
      chunked: true
    });
    assert.equal(r.status, 200);
    echo = JSON.parse(r.body.toString());
    assert.equal(Buffer.from(echo.b64, 'base64').toString(), 'chunked-payload');
  });

  it('X8: upstream timeout returns 504 and appends nothing', async () => {
    const before = recorder.getCassette().interactions.length;
    const r = await raw(recPort, '/slow');
    assert.equal(r.status, 504);
    assert.equal(recorder.getCassette().interactions.length, before);
  });

  it('X9: SSE is passed through and not recorded', async () => {
    const before = recorder.getCassette().interactions.length;
    const r = await raw(recPort, '/sse');
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), 'data: one\n\ndata: two\n\n');
    assert.equal(recorder.getCassette().interactions.length, before);
    assert.ok(warnings.some((w) => w.code === 'sse_not_recorded'));
  });

  it('X31 (record side): upstream 404 is recorded', async () => {
    const r = await raw(recPort, '/missing');
    assert.equal(r.status, 404);
    assert.equal(r.headers['x-mockora-cassette'], 'recorded');
  });

  it('X44: secret query params are redacted in storage', async () => {
    await raw(recPort, '/q?token=live&x=1');
    const stored = recorder.getCassette().interactions.find((i) => i.request.path.startsWith('/q'))!;
    assert.equal(stored.request.path, '/q?token=%5BREDACTED%5D&x=1');
  });

  it('X11: 10 parallel records get unique sequences in arrival order', async () => {
    const before = recorder.getCassette().interactions.length;
    await Promise.all(
      Array.from({ length: 10 }, (_, n) => raw(recPort, `/seq?n=${n}`))
    );
    const all = recorder.getCassette().interactions;
    assert.equal(all.length, before + 10);
    const seqs = all.map((i) => i.sequence);
    assert.equal(new Set(seqs).size, seqs.length);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  });

  it('X18: stop flushes; every acknowledged entry reached the sink', async () => {
    await recorder.stop();
    const inMemory = recorder.getCassette().interactions.map((i) => i.sequence);
    assert.deepEqual(
      appended.map((i) => i.sequence).sort((a, b) => a - b),
      inMemory
    );
  });

  describe('REPLAY offline (X27, X31, RM-1, idempotency)', () => {
    let replayer: MockServer;
    before(async () => {
      // upstream is stopped: replay must not need it
      await new Promise<void>((r) => upstream.server.close(() => r()));
      upstream.server = createServer();
      upstream.server.listen(0);
      const doc: CassetteDocument = { version: 1, interactions: [...appended] };
      replayer = new MockServer(env(replayPort, { trafficMode: 'replay' }), { cassette: doc });
      await replayer.start();
    });
    after(async () => {
      await replayer.stop();
    });

    it('X27: recorded responses come back identical, offline', async () => {
      let r = await raw(replayPort, '/png');
      assert.ok(r.body.equals(PNG));
      assert.equal(r.headers['x-mockora-cassette'], 'hit');
      assert.equal(r.headers['content-length'], String(PNG.length));
      r = await raw(replayPort, '/gzip');
      assert.equal(r.body.toString(), '{"zipped":true}');
      r = await raw(replayPort, '/weird');
      assert.ok(r.body.equals(Buffer.from([1, 2, 3, 250])));
      assert.equal(r.headers['content-encoding'], 'x-custom');
      r = await raw(replayPort, '/redirect');
      assert.equal(r.status, 302);
      r = await raw(replayPort, '/q?x=1&token=different-live-token');
      assert.equal(r.status, 200);
    });

    it('X31: recorded 404 vs miss 404 are distinguishable', async () => {
      const recorded = await raw(replayPort, '/missing');
      assert.equal(recorded.status, 404);
      assert.equal(recorded.headers['x-mockora-cassette'], 'hit');
      const miss = await raw(replayPort, '/never-recorded');
      assert.equal(miss.status, 404);
      assert.equal(miss.headers['x-mockora-cassette'], 'miss');
      assert.deepEqual(JSON.parse(miss.body.toString()).failedChecks, ['path']);
    });

    it('X36: once used, an entry is not repeated', async () => {
      const r = await raw(replayPort, '/png');
      assert.equal(r.status, 404);
      assert.deepEqual(JSON.parse(r.body.toString()).failedChecks, ['occurrences_exhausted']);
    });

    it('X15 / X16 / ID-3 / ID-4: idempotency scoped by path; cached replay consumes nothing', async () => {
      const multi: CassetteDocument = {
        version: 1,
        interactions: appended.filter((i) => i.request.path.startsWith('/seq'))
      };
      await replayer.setCassette(multi);
      const h = { 'idempotency-key': 'k-1' };
      let r = await raw(replayPort, '/seq?n=1', { headers: h });
      assert.equal(r.status, 200);
      assert.equal(r.headers['x-idempotent-replay'], undefined);
      r = await raw(replayPort, '/seq?n=1', { headers: h });
      assert.equal(r.headers['x-idempotent-replay'], 'true');
      assert.equal(JSON.parse(r.body.toString()).n, '1');
      // X15: same key on another path is not a cache hit (normal match)
      r = await raw(replayPort, '/seq?n=2', { headers: h });
      assert.equal(r.headers['x-idempotent-replay'], undefined);
      assert.equal(r.status, 200);
      // X16: fresh random key per run matches normally
      r = await raw(replayPort, '/seq?n=3', { headers: { 'idempotency-key': `rand-${Math.random()}` } });
      assert.equal(r.status, 200);
    });

    it('ID-4: same key with a different body returns 422', async () => {
      const doc: CassetteDocument = {
        version: 1,
        interactions: appended.filter((i) => i.request.path === '/echo')
      };
      await replayer.setCassette(doc);
      const h = { 'idempotency-key': 'pay-1', 'content-type': 'application/x-www-form-urlencoded' };
      let r = await raw(replayPort, '/echo', { method: 'POST', headers: h, body: Buffer.from('a=%20x&b=2') });
      assert.equal(r.status, 200);
      r = await raw(replayPort, '/echo', { method: 'POST', headers: h, body: Buffer.from('a=1') });
      assert.equal(r.status, 422);
    });

    it('X45: upload/clear reset the session (new epoch)', async () => {
      const before = (await raw(replayPort, '/x')).headers['x-mockora-session'];
      await replayer.clearCassette();
      const afterClear = (await raw(replayPort, '/x')).headers['x-mockora-session'];
      assert.notEqual(before, afterClear);
      await replayer.setCassette(createEmptyCassette());
      const afterUpload = (await raw(replayPort, '/x')).headers['x-mockora-session'];
      assert.notEqual(afterClear, afterUpload);
    });
  });
});

describe('RECORD caps and RF-9', () => {
  let upstream: { server: Server; port: number };
  let server: MockServer;
  let port = 0;
  const warnings: CassetteWarning[] = [];
  before(async () => {
    port = await freePort();
    upstream = await startUpstream([]);
    server = new MockServer(
      env(port, { trafficMode: 'record', cassetteTargetBaseUrl: `http://127.0.0.1:${upstream.port}` }),
      {
        cassetteLimits: { maxEntries: 2, maxBodyBytes: 32, maxCassetteBytes: 10_000_000 },
        onCassetteWarning: (w) => warnings.push(w)
      }
    );
    await server.start();
  });
  after(async () => {
    await server.stop();
    await new Promise<void>((r) => upstream.server.close(() => r()));
  });

  it('X46: a body over the cap is aborted (D-11, 502); entries over the cap are forwarded but not appended', async () => {
    let r = await raw(port, '/big');
    assert.equal(r.status, 502);
    assert.equal(JSON.parse(r.body.toString()).reason, 'upstream_body_too_large');
    assert.equal(r.headers['x-mockora-cassette'], 'skipped');
    await raw(port, '/one');
    await raw(port, '/two');
    r = await raw(port, '/three');
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-mockora-cassette'], 'skipped');
    assert.equal(server.getCassette().interactions.length, 2);
    assert.ok(warnings.some((w) => w.code === 'cap_body'));
    assert.ok(warnings.some((w) => w.code === 'cap_entries'));
  });

  it('RF-9: empty target returns 502 and appends nothing', async () => {
    const port = await freePort();
    const s = new MockServer(env(port, { trafficMode: 'record', cassetteTargetBaseUrl: '' }));
    await s.start();
    try {
      const r = await raw(port, '/x');
      assert.equal(r.status, 502);
      assert.equal(s.getCassette().interactions.length, 0);
    } finally {
      await s.stop();
    }
  });
});
