import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  type CassetteInteraction,
  type EnvironmentDefinition
} from '@mockora/shared';
import { EMPTY_BODY_HASH } from './cassette.js';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

function entry(sequence: number, path: string, body: string): CassetteInteraction {
  return {
    id: `txn_${sequence}`,
    sequence,
    state_required: '',
    state_next: '',
    recordedAt: new Date().toISOString(),
    request: { method: 'GET', path, headers: {}, body_hash: EMPTY_BODY_HASH },
    response: {
      status: 200,
      headers: { 'content-type': ['text/plain'] },
      body,
      bodyEncoding: 'utf8'
    }
  };
}

const base = (port: number, partial: Partial<EnvironmentDefinition> = {}) =>
  createDefaultEnvironment({ id: `env-hr-${port}`, port, hostname: '127.0.0.1', cors: false, ...partial });

describe('A5 hot-reload', () => {
  it('X17: a route/folder save mid-replay keeps the session; new routes apply at once', async () => {
    const port = await freePort();
    const env = base(port, { trafficMode: 'replay' });
    const server = new MockServer(env, {
      cassette: { version: 1, interactions: [entry(1, '/a', 'first'), entry(2, '/a', 'second')] }
    });
    await server.start();
    try {
      let r = await fetch(`http://127.0.0.1:${port}/a`);
      assert.equal(await r.text(), 'first');
      const epoch = r.headers.get('x-mockora-session');
      const applied = await server.apply({
        ...env,
        folders: [{ id: 'f1', name: 'Folder', sortOrder: 0 }],
        routes: [
          createDefaultRoute({
            method: 'GET',
            path: '/new',
            responses: [createDefaultResponse({ body: 'new-route', headers: [] })]
          })
        ]
      } as EnvironmentDefinition);
      assert.deepEqual(applied, { restartRequired: false, sessionReset: false });
      r = await fetch(`http://127.0.0.1:${port}/a`);
      assert.equal(r.headers.get('x-mockora-session'), epoch);
      assert.equal(await r.text(), 'second');
      r = await fetch(`http://127.0.0.1:${port}/new`);
      assert.equal(await r.text(), 'new-route');
    } finally {
      await server.stop();
    }
  });

  it('a listen-config change asks for a restart and changes nothing', async () => {
    const port = await freePort();
    const env = base(port);
    const server = new MockServer(env);
    await server.start();
    try {
      const applied = await server.apply({ ...env, port: port + 1 });
      assert.equal(applied.restartRequired, true);
      const r = await fetch(`http://127.0.0.1:${port}/nothing`);
      assert.equal(r.status, 404);
      await r.arrayBuffer();
    } finally {
      await server.stop();
    }
  });

  describe('mode switches (X26, X47)', () => {
    let upstream: Server;
    let upstreamPort: number;
    before(async () => {
      upstream = createServer((req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.end(`up:${req.url}`);
      });
      await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
      upstreamPort = (upstream.address() as AddressInfo).port;
    });
    after(async () => {
      await new Promise<void>((r) => upstream.close(() => r()));
    });

    it('X47 / X26: record → replay flushes pending appends first, then replay → mock', async () => {
      const port = await freePort();
      const sunk: CassetteInteraction[] = [];
      let releaseSink!: () => void;
      const sinkGate = new Promise<void>((r) => (releaseSink = r));
      const env = base(port, {
        trafficMode: 'record',
        cassetteTargetBaseUrl: `http://127.0.0.1:${upstreamPort}`
      });
      const server = new MockServer(env, {
        cassetteSink: {
          append: async (i) => {
            await sinkGate;
            sunk.push(i);
          }
        }
      });
      await server.start();
      try {
        const inflight = fetch(`http://127.0.0.1:${port}/x`);
        // wait until the append is pending (upstream answered, sink blocked)
        for (let i = 0; i < 100 && server.getCassetteStats().pendingAppends === 0; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(server.getCassetteStats().pendingAppends, 1);
        const epochBefore = server.sessionEpoch;
        const applying = server.apply({ ...env, trafficMode: 'replay' });
        setTimeout(releaseSink, 50);
        const applied = await applying;
        assert.equal(sunk.length, 1, 'flushed before the switch completed');
        assert.equal(applied.sessionReset, true);
        assert.notEqual(server.sessionEpoch, epochBefore);
        assert.equal(await (await inflight).text(), `up:/x`);

        let r = await fetch(`http://127.0.0.1:${port}/x`);
        assert.equal(r.headers.get('x-mockora-cassette'), 'hit');
        assert.equal(await r.text(), 'up:/x');

        await server.apply({ ...env, trafficMode: 'mock' });
        r = await fetch(`http://127.0.0.1:${port}/x`);
        assert.equal(r.status, 404);
        // SQ-7: the session epoch is exposed in every mode now
        assert.ok(r.headers.get('x-mockora-session'));
        assert.equal(server.getCassette().interactions.length, 1, 'cassette kept');
        await r.arrayBuffer();
      } finally {
        await server.stop();
      }
    });
  });
});

describe('A7 / ED-1..3 runtime', () => {
  let server: MockServer;
  let port = 0;
  before(async () => {
    port = await freePort();
    // Built without normalizeEnvironment on purpose: the runtime itself must
    // ignore hidden static fields even if they are present.
    const hidden = { statusCode: 418, headers: [{ key: 'X-Hidden', value: '1' }], body: 'hidden' };
    const env = base(port, {
      routes: [
        createDefaultRoute({
          method: 'GET',
          path: '/body-only',
          responses: [
            createDefaultResponse({
              ...hidden,
              mode: 'script',
              script: { source: 'export default async function handler() { return { body: { ok: true } }; }' }
            })
          ]
        }),
        createDefaultRoute({
          method: 'GET',
          path: '/text-only',
          responses: [
            createDefaultResponse({
              ...hidden,
              mode: 'script',
              script: { source: 'export default async function handler() { return { body: "plain" }; }' }
            })
          ]
        }),
        createDefaultRoute({
          method: 'GET',
          path: '/empty-script',
          responses: [createDefaultResponse({ ...hidden, mode: 'script', script: { source: '   ' } })]
        }),
        createDefaultRoute({
          method: 'GET',
          path: '/no-file',
          responses: [createDefaultResponse({ ...hidden, mode: 'file' })]
        }),
        createDefaultRoute({
          method: 'GET',
          path: '/empty-fm',
          responses: [
            createDefaultResponse({
              ...hidden,
              mode: 'forward-mutate',
              forwardMutate: { originBaseUrl: '', script: { source: '' } }
            })
          ]
        })
      ]
    });
    server = new MockServer(env);
    await server.start();
  });
  after(async () => {
    await server.stop();
  });

  it('X32: a script returning only a body gets 200 and a derived content-type', async () => {
    let r = await fetch(`http://127.0.0.1:${port}/body-only`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(r.headers.get('x-hidden'), null);
    assert.deepEqual(await r.json(), { ok: true });
    r = await fetch(`http://127.0.0.1:${port}/text-only`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/plain/);
    assert.equal(await r.text(), 'plain');
  });

  it('X48 / ED-3: empty handlers return 500, never the hidden body', async () => {
    for (const p of ['/empty-script', '/no-file', '/empty-fm']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.equal(r.status, 500, p);
      const text = await r.text();
      assert.ok(!text.includes('hidden'), p);
      assert.ok(JSON.parse(text).error, p);
    }
  });
});
