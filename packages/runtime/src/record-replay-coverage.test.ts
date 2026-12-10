/**
 * Record/replay items that were implemented without a direct test:
 * CM-3 (log mode), ID-2 (Idempotency-Key not matched, kept for diagnostics),
 * ID-6 (idempotency cache across a hot-swap, not across a restart) and
 * RR-NO-ENV-HDR (record and replay get no environment headers or webhooks).
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  type CassetteInteraction,
  type EnvironmentDefinition
} from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';
import { closeServer as close } from './http.test-util.js';

type Hit = { url: string; headers: IncomingHttpHeaders };

function listen(handler: (hit: Hit, res: import('node:http').ServerResponse) => void) {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const hit = { url: req.url!, headers: req.headers };
      hits.push(hit);
      handler(hit, res);
    });
  });
  return new Promise<{ server: Server; port: number; hits: Hit[] }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: (server.address() as AddressInfo).port, hits })
    )
  );
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('record/replay coverage (CM-3, ID-2, ID-6, RR-NO-ENV-HDR)', () => {
  let upstream: Awaited<ReturnType<typeof listen>>;
  let webhook: Awaited<ReturnType<typeof listen>>;
  let recorder: MockServer;
  const recorded: CassetteInteraction[] = [];
  let REC = 0;
  let REPLAY = 0;
  // a restart gets a fresh port: the fetch keep-alive pool still holds the old socket
  let RESTARTED = 0;
  let base: (port: number, p: Partial<EnvironmentDefinition>) => EnvironmentDefinition;

  before(async () => {
    [REC, REPLAY, RESTARTED] = [await freePort(), await freePort(), await freePort()];
    upstream = await listen((hit, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ url: hit.url }));
    });
    webhook = await listen((_hit, res) => res.end('ok'));
    base = (port, p) =>
      createDefaultEnvironment({
        id: `env-cov-${port}`,
        port,
        hostname: '127.0.0.1',
        cors: false,
        // RR-NO-ENV-HDR: these must only ever reach matched route responses
        headers: [{ key: 'X-Env-Header', value: 'env' }],
        callbacks: [
          {
            id: 'cb1',
            name: 'env webhook',
            method: 'POST',
            uri: `http://127.0.0.1:${webhook.port}/hook`,
            headers: [],
            body: '{}',
            delayMs: 0,
            enabled: true
          }
        ],
        routes: [
          createDefaultRoute({
            method: 'GET',
            path: '/matched',
            responses: [createDefaultResponse({ body: 'route', isDefault: true })]
          })
        ],
        ...p
      });
    recorder = new MockServer(
      base(REC, { trafficMode: 'record', cassetteTargetBaseUrl: `http://127.0.0.1:${upstream.port}` }),
      { cassetteSink: { append: async (i) => void recorded.push(i) } }
    );
    await recorder.start();
  });

  after(async () => {
    await recorder.stop().catch(() => undefined);
    await close(upstream.server);
    await close(webhook.server);
  });

  it('RR-NO-ENV-HDR: RECORD forwarding gets no environment headers and fires no environment webhooks', async () => {
    const r = await fetch(`http://127.0.0.1:${REC}/pay`, { headers: { 'idempotency-key': 'k-rec' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-mockora-cassette'), 'recorded');
    assert.equal(r.headers.get('x-env-header'), null, 'no env header on a recorded response');
    const forwarded = upstream.hits.find((h) => h.url === '/pay')!;
    assert.equal(forwarded.headers['x-env-header'], undefined, 'no env header sent upstream');
    await wait(100);
    assert.equal(webhook.hits.length, 0, 'no env webhook for record traffic');

    // control: a matched route does get both, so the assertions above are not vacuous
    const m = await fetch(`http://127.0.0.1:${REC}/matched`);
    assert.equal(await m.text(), 'route');
    assert.equal(m.headers.get('x-env-header'), 'env');
    for (let i = 0; i < 20 && webhook.hits.length === 0; i += 1) await wait(25);
    assert.equal(webhook.hits.length, 1, 'env webhook fires for a matched route');
    webhook.hits.length = 0;
  });

  it('CM-3: request log entries carry mode record', () => {
    const logs = recorder.getLogs();
    const rec = logs.find((l) => l.path === '/pay');
    assert.ok(rec, JSON.stringify(logs.map((l) => [l.path, l.mode])));
    assert.equal(rec.mode, 'record');
  });

  it('ID-2: the Idempotency-Key is stored for diagnostics only', () => {
    const entry = recorded.find((i) => i.request.path === '/pay')!;
    assert.ok(entry);
    assert.equal(entry.request.idempotencyKey, 'k-rec');
  });

  describe('replay', () => {
    let replayer: MockServer;
    before(async () => {
      replayer = new MockServer(base(REPLAY, { trafficMode: 'replay' }));
      await replayer.start();
      await replayer.setCassette({ version: 1, interactions: recorded.filter((i) => i.request.path === '/pay') });
    });
    after(async () => {
      await replayer.stop().catch(() => undefined);
    });

    it('ID-2: a different (or no) Idempotency-Key still matches the recorded entry', async () => {
      const r = await fetch(`http://127.0.0.1:${REPLAY}/pay`, { headers: { 'idempotency-key': 'k-other' } });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-mockora-cassette'), 'hit');
    });

    it('RR-NO-ENV-HDR: cassette REPLAY gets no environment headers or webhooks', async () => {
      await replayer.setCassette({ version: 1, interactions: recorded.filter((i) => i.request.path === '/pay') });
      const r = await fetch(`http://127.0.0.1:${REPLAY}/pay`);
      assert.equal(r.headers.get('x-mockora-cassette'), 'hit');
      assert.equal(r.headers.get('x-env-header'), null);
      await wait(100);
      assert.equal(webhook.hits.length, 0);
    });

    it('CM-3: request log entries carry mode replay', () => {
      const entry = replayer.getLogs().find((l) => l.mode === 'replay');
      assert.ok(entry, JSON.stringify(replayer.getLogs().map((l) => l.mode)));
    });

    it('ID-6: the idempotency cache survives a settings hot-swap but not a restart (new epoch)', async () => {
      await replayer.setCassette({ version: 1, interactions: recorded.filter((i) => i.request.path === '/pay') });
      const h = { 'idempotency-key': 'id6' };
      let r = await fetch(`http://127.0.0.1:${REPLAY}/pay`, { headers: h });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-idempotent-replay'), null);
      const epoch = r.headers.get('x-mockora-session');

      // A5 settings save: hot-swap, same session, cached replay
      const applied = await replayer.apply(base(REPLAY, { trafficMode: 'replay', latencyMs: 0, name: 'renamed' }));
      assert.equal(applied.sessionReset, false);
      r = await fetch(`http://127.0.0.1:${REPLAY}/pay`, { headers: h });
      assert.equal(r.headers.get('x-mockora-session'), epoch);
      assert.equal(r.headers.get('x-idempotent-replay'), 'true', 'cache kept across the hot-swap');

      // owner restart: a new server instance starts a new epoch with an empty cache
      await replayer.stop();
      replayer = new MockServer(base(RESTARTED, { trafficMode: 'replay' }));
      await replayer.start();
      await replayer.setCassette({ version: 1, interactions: recorded.filter((i) => i.request.path === '/pay') });
      r = await fetch(`http://127.0.0.1:${RESTARTED}/pay`, { headers: h });
      assert.notEqual(r.headers.get('x-mockora-session'), epoch);
      assert.equal(r.headers.get('x-idempotent-replay'), null, 'no cache after a restart');
      assert.equal(r.headers.get('x-mockora-cassette'), 'hit');
    });
  });
});
