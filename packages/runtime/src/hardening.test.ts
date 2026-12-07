import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  createEmptyCassette,
  type CassetteDocument,
  type CassetteInteraction,
  type EnvironmentDefinition
} from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';
import { httpGet as get, listenOnFreePort as listen } from './http.test-util.js';

function env(port: number, partial: Partial<EnvironmentDefinition>) {
  return createDefaultEnvironment({ id: `env-h-${port}`, port, hostname: '127.0.0.1', cors: false, ...partial });
}

function interaction(sequence: number, p: string): CassetteInteraction {
  return {
    id: `txn_${sequence}`,
    sequence,
    state_required: '',
    state_next: `s${sequence}`,
    recordedAt: new Date().toISOString(),
    request: { method: 'GET', path: p, headers: {}, body_hash: '' },
    response: { status: 200, headers: {}, body: p, bodyEncoding: 'utf8' }
  } as unknown as CassetteInteraction;
}

describe('D-11: upstream body cap is enforced while streaming', () => {
  let upstream: Server;
  let upstreamPort = 0;
  let bytesWritten = 0;
  let aborted = false;
  before(async () => {
    upstream = createServer((req, res) => {
      if (req.url === '/declared') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(10 * 1024 * 1024) });
        res.write('x'.repeat(1024));
        // never finishes on its own; must be aborted by the client
        req.socket.once('close', () => (aborted = true));
        return;
      }
      // chunked, no content-length: 1 KB every 2 ms, up to 2 MB
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(1024, 1);
      const timer = setInterval(() => {
        if (bytesWritten >= 2 * 1024 * 1024) {
          clearInterval(timer);
          res.end();
          return;
        }
        bytesWritten += chunk.length;
        res.write(chunk);
      }, 2);
      res.on('close', () => {
        clearInterval(timer);
        aborted = true;
      });
    });
    upstreamPort = await listen(upstream);
  });
  after(async () => {
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('RECORD aborts a streamed body at the cap (no Content-Length) and appends nothing', async () => {
    const port = await freePort();
    const s = new MockServer(
      env(port, { trafficMode: 'record', cassetteTargetBaseUrl: `http://127.0.0.1:${upstreamPort}` }),
      { cassetteLimits: { maxEntries: 100, maxBodyBytes: 16 * 1024, maxCassetteBytes: 10_000_000 } }
    );
    await s.start();
    try {
      bytesWritten = 0;
      aborted = false;
      const r = await get(port, '/stream');
      assert.equal(r.status, 502);
      assert.equal(JSON.parse(r.body).reason, 'upstream_body_too_large');
      assert.equal(r.headers['x-mockora-cassette'], 'skipped');
      assert.equal(s.getCassette().interactions.length, 0);
      await new Promise((res) => setTimeout(res, 50));
      assert.ok(aborted, 'upstream connection was torn down');
      assert.ok(bytesWritten < 512 * 1024, `upstream kept streaming: ${bytesWritten} bytes`);
    } finally {
      await s.stop();
    }
  });

  it('RECORD refuses a declared Content-Length over the cap before reading it', async () => {
    const port = await freePort();
    const s = new MockServer(
      env(port, { trafficMode: 'record', cassetteTargetBaseUrl: `http://127.0.0.1:${upstreamPort}` }),
      { cassetteLimits: { maxEntries: 100, maxBodyBytes: 4096, maxCassetteBytes: 10_000_000 } }
    );
    await s.start();
    try {
      aborted = false;
      const r = await get(port, '/declared');
      assert.equal(r.status, 502);
      assert.equal(JSON.parse(r.body).limit, 4096);
      await new Promise((res) => setTimeout(res, 50));
      assert.ok(aborted);
    } finally {
      await s.stop();
    }
  });

  it('proxy fallback aborts at upstreamMaxBytes with a reason', async () => {
    const port = await freePort();
    const s = new MockServer(
      env(port, { proxy: { enabled: true, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, removePrefix: false } as never }),
      { upstreamMaxBytes: 8 * 1024 }
    );
    await s.start();
    try {
      bytesWritten = 0;
      const r = await get(port, '/stream');
      assert.equal(r.status, 502);
      assert.equal(JSON.parse(r.body).reason, 'upstream_body_too_large');
    } finally {
      await s.stop();
    }
  });
});

describe('D-8: upload/clear vs an in-flight RECORD', () => {
  let upstream: Server;
  let upstreamPort = 0;
  let releaseUpstream: (() => void) | null = null;
  before(async () => {
    upstream = createServer((req, res) => {
      const finish = () => {
        res.setHeader('content-type', 'text/plain');
        res.end(`up:${req.url}`);
      };
      if (req.url === '/held') releaseUpstream = finish;
      else finish();
    });
    upstreamPort = await listen(upstream);
  });
  after(async () => {
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  /** A durable sink that behaves like the file/PG store: append + replace. */
  function makeSink(appendDelayMs = 0) {
    const disk: CassetteInteraction[] = [];
    return {
      disk,
      sink: {
        append: async (i: CassetteInteraction) => {
          if (appendDelayMs) await new Promise((r) => setTimeout(r, appendDelayMs));
          disk.push(i);
        }
      },
      replace: async (doc: CassetteDocument) => {
        await new Promise((r) => setTimeout(r, 20));
        disk.splice(0, disk.length, ...doc.interactions);
      }
    };
  }

  it('a record that completes during the replace is dropped from memory and disk', async () => {
    const port = await freePort();
    const store = makeSink();
    const s = new MockServer(
      env(port, { trafficMode: 'record', cassetteTargetBaseUrl: `http://127.0.0.1:${upstreamPort}` }),
      { cassetteSink: store.sink }
    );
    await s.start();
    try {
      const inFlight = get(port, '/held');
      while (!releaseUpstream) await new Promise((r) => setTimeout(r, 5));
      const uploaded: CassetteDocument = { version: 1, interactions: [interaction(1, '/uploaded')] };
      // finish the upstream while the durable replace is running
      const replacing = s.replaceCassette(uploaded, async () => {
        releaseUpstream!();
        await store.replace(uploaded);
      });
      const [r] = await Promise.all([inFlight, replacing]);
      assert.equal(r.status, 200);
      assert.equal(r.headers['x-mockora-cassette'], 'skipped');
      assert.deepEqual(store.disk.map((i) => i.request.path), ['/uploaded']);
      assert.deepEqual(s.getCassette().interactions.map((i) => i.request.path), ['/uploaded']);
      // a record after the swap appends after the uploaded entries, on both sides
      const next = await get(port, '/after');
      assert.equal(next.headers['x-mockora-cassette'], 'recorded');
      assert.deepEqual(store.disk.map((i) => i.sequence), [1, 2]);
      assert.deepEqual(s.getCassette().interactions.map((i) => i.sequence), [1, 2]);
    } finally {
      releaseUpstream = null;
      await s.stop();
    }
  });

  it('an append already at the sink lands before the clear, so the clear wins', async () => {
    const port = await freePort();
    const store = makeSink(60);
    const s = new MockServer(
      env(port, { trafficMode: 'record', cassetteTargetBaseUrl: `http://127.0.0.1:${upstreamPort}` }),
      { cassetteSink: store.sink }
    );
    await s.start();
    try {
      const recording = get(port, '/slow-append');
      await new Promise((r) => setTimeout(r, 25)); // response sent upstream, append in progress
      const empty = createEmptyCassette();
      await Promise.all([recording, s.replaceCassette(empty, () => store.replace(empty))]);
      assert.deepEqual(store.disk, []);
      assert.equal(s.getCassette().interactions.length, 0);
    } finally {
      await s.stop();
    }
  });
});

describe('D-10: file responses in server mode', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mockora-fileroot-'));
    await writeFile(path.join(dir, 'ok.txt'), 'inside');
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function fileEnv(port: number, filePath: string) {
    return env(port, {
      routes: [
        createDefaultRoute({
          method: 'GET',
          path: '/f',
          responses: [createDefaultResponse({ mode: 'file', filePath, isDefault: true })]
        })
      ]
    });
  }

  it('without MOCKORA_FILE_ROOT a file route is 403 with a clear reason, not 500', async () => {
    const port = await freePort();
    const s = new MockServer(fileEnv(port, '/etc/passwd'), { serverMode: true, fileRoot: null });
    await s.start();
    try {
      const r = await get(port, '/f');
      assert.equal(r.status, 403);
      const body = JSON.parse(r.body);
      assert.equal(body.reason, 'file_access_denied');
      assert.match(body.error, /MOCKORA_FILE_ROOT/);
      assert.doesNotMatch(r.body, /root:/);
    } finally {
      await s.stop();
    }
  });

  it('outside the root is 403 even for a path that does not exist; inside is served', async () => {
    const insidePort = await freePort();
    const outsidePort = await freePort();
    const outside = new MockServer(fileEnv(outsidePort, '../../no/such/file'), { serverMode: true, fileRoot: dir });
    await outside.start();
    try {
      const r = await get(outsidePort, '/f');
      assert.equal(r.status, 403);
      assert.match(JSON.parse(r.body).error, /outside MOCKORA_FILE_ROOT/);
    } finally {
      await outside.stop();
    }
    const inside = new MockServer(fileEnv(insidePort, 'ok.txt'), { serverMode: true, fileRoot: dir });
    await inside.start();
    try {
      const r = await get(insidePort, '/f');
      assert.equal(r.status, 200);
      assert.equal(r.body, 'inside');
    } finally {
      await inside.stop();
    }
  });
});

describe('D-9: forward-mutate refused by egress answers with the reason', () => {
  it('returns 403 egress_denied and never runs the handler', async () => {
    const port = await freePort();
    const s = new MockServer(
      env(port, {
        routes: [
          createDefaultRoute({
            method: 'GET',
            path: '/fm',
            responses: [
              createDefaultResponse({
                mode: 'forward-mutate',
                isDefault: true,
                forwardMutate: {
                  originBaseUrl: 'http://127.0.0.1:9',
                  forwardHeaders: false,
                  script: { source: 'export default async function handler() { return { statusCode: 299, body: "ran" }; }' }
                } as never
              })
            ]
          })
        ]
      }),
      {
        serverMode: true,
        egressPolicy: () => ({ enforce: true, allowHosts: ['127.0.0.1'], allowPrivate: false })
      }
    );
    await s.start();
    try {
      const r = await get(port, '/fm');
      assert.equal(r.status, 403);
      const body = JSON.parse(r.body);
      assert.equal(body.reason, 'egress_denied');
      assert.equal(body.detail, 'private_address');
    } finally {
      await s.stop();
    }
  });
});

describe('D-13: proxy fallback and callbacks go through the egress policy', () => {
  let upstream: Server;
  let upstreamPort = 0;
  let hits: string[] = [];
  before(async () => {
    upstream = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => res.end('upstream'));
    });
    upstreamPort = await listen(upstream);
  });
  after(() => new Promise<void>((r) => upstream.close(() => r())));

  const policy = (allowPrivate: boolean) => () => ({
    enforce: true,
    allowHosts: ['127.0.0.1'],
    allowPrivate
  });

  for (const allowPrivate of [false, true]) {
    it(`proxy fallback ${allowPrivate ? 'reaches an allowed upstream' : 'is refused for a private upstream'}`, async () => {
      const port = await freePort();
      hits = [];
      const s = new MockServer(
        env(port, { proxy: { enabled: true, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}` } }),
        { serverMode: true, egressPolicy: policy(allowPrivate) }
      );
      await s.start();
      try {
        const r = await get(port, '/not-mocked');
        if (allowPrivate) {
          assert.equal(r.status, 200);
          assert.equal(r.body, 'upstream');
          assert.deepEqual(hits, ['GET /not-mocked']);
        } else {
          assert.equal(r.status, 403);
          assert.equal(JSON.parse(r.body).reason, 'egress_denied');
          assert.deepEqual(hits, [], 'upstream never contacted');
        }
      } finally {
        await s.stop();
      }
    });
  }

  for (const allowPrivate of [false, true]) {
    it(`callbacks ${allowPrivate ? 'fire to an allowed target' : 'are not sent to a private target'}`, async () => {
      const port = await freePort();
      hits = [];
      const s = new MockServer(
        env(port, {
          routes: [createDefaultRoute({ method: 'GET', path: '/hook' })],
          callbacks: [
            {
              id: 'cb1',
              name: 'cb',
              method: 'POST',
              uri: `http://127.0.0.1:${upstreamPort}/cb`,
              headers: [],
              body: '{}',
              delayMs: 0,
              enabled: true
            }
          ]
        }),
        { serverMode: true, egressPolicy: policy(allowPrivate) }
      );
      await s.start();
      try {
        const r = await get(port, '/hook');
        assert.equal(r.status, 200);
        await new Promise((res) => setTimeout(res, 150));
        assert.deepEqual(hits, allowPrivate ? ['POST /cb'] : []);
      } finally {
        await s.stop();
      }
    });
  }
});
