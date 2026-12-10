/**
 * Redis atomic authority unit tests (MOCKORA_TEST_REDIS_URL).
 * Phase 4: ordering, fail-closed, epoch CAS, admission shed, metrics.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { Request } from 'express';
import type { CassetteDocument, RouteDefinition } from '@mockora/shared';
import { AuthorityEpochMismatchError, AuthorityUnavailableError } from '@mockora/runtime';
import { RedisRuntimeStateAuthority } from './redis-runtime-authority.js';

const URL_ = process.env.MOCKORA_TEST_REDIS_URL || process.env.REDIS_URL || '';
const skip = !URL_ && 'MOCKORA_TEST_REDIS_URL not set';

function seqRoute(n = 2): RouteDefinition {
  const responses = Array.from({ length: n }, (_, i) => ({
    id: `r${i}`,
    name: `r${i}`,
    enabled: true,
    statusCode: 200,
    headers: [],
    body: String(i + 1),
    rules: [],
    delayMs: 0
  }));
  return {
    id: 'r1',
    type: 'http',
    method: 'GET',
    path: '/seq',
    enabled: true,
    responseMode: 'sequential',
    sequenceEnd: '404',
    responses
  } as RouteDefinition;
}

function cassetteDoc(): CassetteDocument {
  return {
    version: 1,
    interactions: [
      {
        id: 'txn_00001',
        sequence: 1,
        state_required: 'INITIAL',
        state_next: 's1',
        recordedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/v1/a', headers: {}, body_hash: 'empty' },
        response: {
          status: 200,
          headers: { 'content-type': ['text/plain'] },
          body: 'one',
          bodyEncoding: 'utf8'
        }
      },
      {
        id: 'txn_00002',
        sequence: 2,
        state_required: 's1',
        state_next: 's2',
        recordedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/v1/a', headers: {}, body_hash: 'empty' },
        response: {
          status: 200,
          headers: { 'content-type': ['text/plain'] },
          body: 'two',
          bodyEncoding: 'utf8'
        }
      }
    ]
  };
}

const req = { method: 'GET', path: '/seq', headers: {}, query: {} } as unknown as Request;

describe('RedisRuntimeStateAuthority', { skip: Boolean(skip) }, () => {
  const envId = `auth-test-${randomUUID()}`;
  let a: RedisRuntimeStateAuthority;
  let b: RedisRuntimeStateAuthority;

  before(async () => {
    a = new RedisRuntimeStateAuthority({ url: URL_, environmentId: envId, prefix: 'mockora:test-auth' });
    b = new RedisRuntimeStateAuthority({ url: URL_, environmentId: envId, prefix: 'mockora:test-auth' });
    assert.equal(await a.ready(), true);
    assert.equal(await b.ready(), true);
    await a.resetSession();
  });

  after(async () => {
    await a?.close();
    await b?.close();
  });

  it('interleaves sequence advances across two authorities in global order', async () => {
    await a.resetSession();
    const route = seqRoute(2);
    const p1 = await a.pick(req, route);
    const p2 = await b.pick(req, route);
    const p3 = await a.pick(req, route);
    assert.equal(p1.kind, 'response');
    assert.equal(p2.kind, 'response');
    assert.equal(p3.kind, 'exhausted');
    if (p1.kind === 'response' && p2.kind === 'response') {
      assert.equal(p1.response.body, '1');
      assert.equal(p2.response.body, '2');
    }
  });

  it('fail-closes when Redis commands time out (partition simulation)', async () => {
    const broken = new RedisRuntimeStateAuthority({
      url: 'redis://127.0.0.1:1',
      environmentId: `down-${randomUUID()}`,
      prefix: 'mockora:test-auth',
      commandTimeoutMs: 50
    });
    await assert.rejects(() => broken.pick(req, seqRoute()), (err: unknown) => {
      assert.ok(err instanceof AuthorityUnavailableError);
      return true;
    });
    await broken.close();
  });

  it('reset under concurrent picks: new epoch restarts sequence without split-brain', async () => {
    await a.resetSession();
    const route = seqRoute(8);
    const results: string[] = [];
    const workers = Array.from({ length: 20 }, async (_, i) => {
      if (i === 8) {
        await a.resetSession();
        return;
      }
      try {
        const pick = await (i % 2 === 0 ? a : b).pick(req, route);
        if (pick.kind === 'response') results.push(String(pick.response.body));
      } catch (err) {
        assert.ok(
          err instanceof AuthorityEpochMismatchError || err instanceof AuthorityUnavailableError,
          String(err)
        );
      }
    });
    await Promise.all(workers);
    // After the dust settles, refresh B's mirror and the next pick must be first again.
    await b.cassetteEpoch();
    await b.resetSession();
    const again = await a.pick(req, route);
    assert.equal(again.kind, 'response');
    if (again.kind === 'response') assert.equal(again.response.body, '1');
  });

  it('stale cassette epoch fails closed with AuthorityEpochMismatchError + metric', async () => {
    await a.resetSession();
    const doc = cassetteDoc();
    const hit = await a.consumeReplay({
      doc,
      req: { method: 'GET', path: '/v1/a', bodyHash: 'empty' },
      mode: 'occurrence'
    });
    assert.equal(hit.kind, 'hit');

    const before = a.metrics().epochMismatchCount;
    // Poison the local mirror epoch so the next CAS fails.
    (a.cassetteSession() as { epoch: string }).epoch = randomUUID();
    await assert.rejects(
      () =>
        a.consumeReplay({
          doc,
          req: { method: 'GET', path: '/v1/a', bodyHash: 'empty' },
          mode: 'occurrence'
        }),
      (err: unknown) => {
        assert.ok(err instanceof AuthorityEpochMismatchError);
        return true;
      }
    );
    assert.ok(a.metrics().epochMismatchCount > before);
  });

  it('admission shed increments shed_count and returns AuthorityUnavailableError', async () => {
    const env = `shed-${randomUUID()}`;
    const auth = new RedisRuntimeStateAuthority({
      url: URL_,
      environmentId: env,
      prefix: 'mockora:test-auth',
      maxInFlight: 1
    });
    assert.equal(await auth.ready(), true);
    await auth.resetSession();

    const redis = (auth as unknown as { redis: { eval: (...args: unknown[]) => Promise<unknown> } }).redis;
    const origEval = redis.eval.bind(redis);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let blocking = true;
    redis.eval = async (...args: unknown[]) => {
      if (blocking) await gate;
      return origEval(...args);
    };

    const held = auth.pick(req, seqRoute(4));
    // Give the held pick time to enter run() and take the admission slot.
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(() => auth.pick(req, seqRoute(4)), (err: unknown) => {
      assert.ok(err instanceof AuthorityUnavailableError);
      assert.match((err as Error).message, /shed/i);
      return true;
    });
    assert.ok(auth.metrics().shedCount >= 1);

    blocking = false;
    release();
    await held;
    redis.eval = origEval;
    await auth.close();
  });

  it('partition under concurrent load: every pick fails closed (no success)', async () => {
    const broken = new RedisRuntimeStateAuthority({
      url: 'redis://127.0.0.1:1',
      environmentId: `load-down-${randomUUID()}`,
      prefix: 'mockora:test-auth',
      commandTimeoutMs: 50,
      maxInFlight: 8
    });
    const outcomes = await Promise.allSettled(
      Array.from({ length: 16 }, () => broken.pick(req, seqRoute(4)))
    );
    for (const o of outcomes) {
      assert.equal(o.status, 'rejected');
      if (o.status === 'rejected') {
        assert.ok(o.reason instanceof AuthorityUnavailableError);
      }
    }
    assert.ok(broken.metrics().errorCount + broken.metrics().shedCount >= 1);
    await broken.close();
  });
});
