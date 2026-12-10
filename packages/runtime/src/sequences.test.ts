import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  normalizeEnvironment,
  type CassetteInteraction,
  type EnvironmentDefinition,
  type RouteDefinition,
  type RouteResponse
} from '@mockora/shared';
import { EMPTY_BODY_HASH } from './cassette.js';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

const resp = (label: string, partial: Partial<RouteResponse> = {}) =>
  createDefaultResponse({ label, body: label, headers: [{ key: 'Content-Type', value: 'text/plain' }], isDefault: false, ...partial });

function env(port: number, routes: RouteDefinition[], partial: Partial<EnvironmentDefinition> = {}) {
  return createDefaultEnvironment({ id: `env-seq-${port}`, port, hostname: '127.0.0.1', cors: false, routes, ...partial });
}

async function calls(port: number, path: string, n: number, init?: RequestInit) {
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, init);
    out.push(r.status === 200 ? await r.text() : `${r.status}:${((await r.json()) as { reason?: string }).reason ?? ''}`);
  }
  return out;
}

async function withServer<T>(e: EnvironmentDefinition, fn: (s: MockServer) => Promise<T>) {
  const s = new MockServer(e);
  await s.start();
  try {
    return await fn(s);
  } finally {
    await s.stop();
  }
}

const seqRoute = (partial: Partial<RouteDefinition>) =>
  createDefaultRoute({ method: 'GET', path: '/s', responses: [resp('1'), resp('2'), resp('3')], responseMode: 'sequential', ...partial });

describe('§14.2 sequential responses and scenarios', () => {
  it('Q1: sequential + loop: 1, 2, 3, 1', async () => {
    const port = await freePort();
    await withServer(env(port, [seqRoute({ sequenceEnd: 'loop' })]), async () => {
      assert.deepEqual(await calls(port, '/s', 4), ['1', '2', '3', '1']);
    });
  });

  it('Q2: stick-on-last: 1, 2, 3, 3', async () => {
    const port = await freePort();
    await withServer(env(port, [seqRoute({ sequenceEnd: 'stick-on-last' })]), async () => {
      assert.deepEqual(await calls(port, '/s', 4), ['1', '2', '3', '3']);
    });
  });

  it('Q3: return 404 at the end: the 4th call is 404 sequence_exhausted', async () => {
    const port = await freePort();
    await withServer(env(port, [seqRoute({ sequenceEnd: '404' })]), async () => {
      assert.deepEqual(await calls(port, '/s', 4), ['1', '2', '3', '404:sequence_exhausted']);
    });
  });

  it('Q4: a rule match mid-sequence wins and the sequence does not advance', async () => {
    const port = await freePort();
    const route = seqRoute({
      responses: [
        resp('1'),
        resp('vip', { rules: [{ target: 'header', modifier: 'x-vip', operator: 'equals', value: 'yes', invert: false }] }),
        resp('2'),
        resp('3')
      ]
    });
    await withServer(env(port, [route]), async () => {
      assert.deepEqual(await calls(port, '/s', 1), ['1']);
      assert.deepEqual(await calls(port, '/s', 1, { headers: { 'x-vip': 'yes' } }), ['vip']);
      assert.deepEqual(await calls(port, '/s', 2), ['2', '3']);
    });
  });

  it('Q5 / SQ-4: scenario pending -> pending -> settled; reset returns to the start', async () => {
    const port = await freePort();
    const sc = (requiredState: string, newState?: string) => ({ name: 'order-123', requiredState, ...(newState ? { newState } : {}) });
    const route = createDefaultRoute({
      method: 'GET',
      path: '/pay',
      responses: [
        resp('pending-1', { scenario: sc('Started', 'pending') }),
        resp('pending-2', { scenario: sc('pending', 'settling') }),
        resp('settled', { scenario: sc('settling', 'settled') }),
        resp('settled-again', { scenario: sc('settled') })
      ]
    });
    await withServer(env(port, [route]), async (s) => {
      assert.deepEqual(await calls(port, '/pay', 4), ['pending-1', 'pending-2', 'settled', 'settled-again']);
      assert.equal((await s.scenarioView()).scenarios['order-123'], 'settled');
      await s.resetScenarios('order-123');
      assert.deepEqual(await calls(port, '/pay', 1), ['pending-1']);
    });
  });

  it('Q6 / A5: a route save mid-sequence keeps the position', async () => {
    const port = await freePort();
    const route = seqRoute({ sequenceEnd: 'loop' });
    const e = env(port, [route]);
    await withServer(e, async (s) => {
      assert.deepEqual(await calls(port, '/s', 2), ['1', '2']);
      await s.apply({ ...e, routes: [{ ...route, documentation: 'edited' }] });
      assert.deepEqual(await calls(port, '/s', 1), ['3']);
    });
  });

  it('Q7: parallel calls each get one response, in order, no duplicates', async () => {
    const port = await freePort();
    const responses = Array.from({ length: 20 }, (_, i) => resp(String(i + 1)));
    await withServer(env(port, [seqRoute({ responses, sequenceEnd: '404' })]), async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => fetch(`http://127.0.0.1:${port}/s`).then((r) => r.text()))
      );
      assert.deepEqual([...results].sort((a, b) => Number(a) - Number(b)), responses.map((r) => r.label));
      assert.equal(new Set(results).size, 20);
    });
  });

  it('Q8: legacy routes without responseMode behave as rules (deterministic default)', async () => {
    const port = await freePort();
    const legacy = normalizeEnvironment({
      id: 'env-seq-limit',
      port: port,
      hostname: '127.0.0.1',
      routes: [{ id: 'r1', method: 'GET', path: '/l', responses: [resp('a', { isDefault: true }), resp('b', { isDefault: true })] }]
    });
    assert.equal(legacy.routes[0]!.responseMode, undefined);
    await withServer(legacy, async () => {
      assert.deepEqual(await calls(port, '/l', 6), ['a', 'a', 'a', 'a', 'a', 'a']);
    });
  });

  it('Q9: scenario filter first, then rules, then the sequence', async () => {
    const port = await freePort();
    const route = seqRoute({
      responses: [
        resp('only-when-open', { scenario: { name: 'door', requiredState: 'open' } }),
        resp('s1'),
        resp('opener', {
          scenario: { name: 'door', newState: 'open' },
          rules: [{ target: 'query', modifier: 'open', operator: 'equals', value: '1', invert: false }]
        }),
        resp('s2')
      ],
      sequenceEnd: 'loop'
    });
    await withServer(env(port, [route]), async () => {
      // door closed: list is [s1, s2]
      assert.deepEqual(await calls(port, '/s', 1), ['s1']);
      // rule wins, moves the scenario, sequence untouched
      assert.deepEqual(await calls(port, '/s?open=1', 1), ['opener']);
      // door open: list is [only-when-open, s1, s2]; position 1 -> s1
      assert.deepEqual(await calls(port, '/s', 2), ['s1', 's2']);
    });
  });

  it('Q10: random with the same seed gives the same order across runs', async () => {
    const portB = await freePort();
    const portA = await freePort();
    const route = createDefaultRoute({
      id: 'rnd',
      method: 'GET',
      path: '/r',
      responseMode: 'random',
      randomSeed: 'mira',
      responses: ['a', 'b', 'c', 'd'].map((l) => resp(l))
    });
    const a = await withServer(env(portA, [route]), () => calls(portA, '/r', 12));
    const b = await withServer(env(portB, [route]), () => calls(portB, '/r', 12));
    assert.deepEqual(a, b);
    assert.ok(new Set(a).size > 1, 'actually random');
  });

  it('Q11: a scenario reset leaves the journal unchanged', async () => {
    const port = await freePort();
    await withServer(env(port, [seqRoute({})]), async (s) => {
      await calls(port, '/s', 2);
      await s.resetScenarios();
      assert.equal((await s.listRequests()).total, 2);
      assert.deepEqual(await calls(port, '/s', 1), ['1']);
    });
  });

  it('Q12: an owner change resets sequences and scenarios with a new X-Mockora-Session', async () => {
    const restartPort = await freePort();
    const port = await freePort();
    const e = env(port, [seqRoute({})]);
    const first = await withServer(e, async () => {
      const r = await fetch(`http://127.0.0.1:${port}/s`);
      await r.text();
      await calls(port, '/s', 1);
      return r.headers.get('x-mockora-session');
    });
    // the new owner (another listener) under a fresh epoch
    await withServer({ ...e, port: restartPort }, async () => {
      const r = await fetch(`http://127.0.0.1:${restartPort}/s`);
      assert.equal(await r.text(), '1');
      assert.notEqual(r.headers.get('x-mockora-session'), first);
    });
  });

  it('Q13 / SQ-8: an unmatched request in replay uses cassette occurrences, not route sequences', async () => {
    const port = await freePort();
    const interaction = (sequence: number, body: string): CassetteInteraction => ({
      id: `t${sequence}`,
      sequence,
      state_required: '',
      state_next: '',
      recordedAt: new Date().toISOString(),
      request: { method: 'GET', path: '/u', headers: {}, body_hash: EMPTY_BODY_HASH },
      response: { status: 200, headers: { 'content-type': ['text/plain'] }, body, bodyEncoding: 'utf8' }
    });
    const e = env(port, [seqRoute({})], { trafficMode: 'replay' });
    const s = new MockServer(e, { cassette: { version: 1, interactions: [interaction(1, 'u1'), interaction(2, 'u2')] } });
    await s.start();
    try {
      assert.deepEqual(await calls(port, '/s', 1), ['1']);
      assert.deepEqual(await calls(port, '/u', 2), ['u1', 'u2']);
      assert.deepEqual(await calls(port, '/s', 1), ['2'], 'route sequence untouched by cassette traffic');
      // SS-2: a cassette session reset resets the sequence too (SQ-5)
      await s.resetCassetteSession();
      assert.deepEqual(await calls(port, '/s', 1), ['1']);
    } finally {
      await s.stop();
    }
  });
});
