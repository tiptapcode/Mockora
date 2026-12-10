/**
 * Redis shared SSE gate tests (MOCKORA_TEST_REDIS_URL).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { AuthorityUnavailableError } from '@mockora/runtime';
import { RedisSharedSseGate } from './redis-shared-sse-gate.js';

const URL_ = process.env.MOCKORA_TEST_REDIS_URL || process.env.REDIS_URL || '';
const skip = !URL_ && 'MOCKORA_TEST_REDIS_URL not set';

describe('RedisSharedSseGate', { skip: Boolean(skip) }, () => {
  const envId = `sse-gate-${randomUUID()}`;
  let a: RedisSharedSseGate;
  let b: RedisSharedSseGate;

  before(async () => {
    a = new RedisSharedSseGate({ url: URL_, environmentId: envId, prefix: 'mockora:test-s' });
    b = new RedisSharedSseGate({ url: URL_, environmentId: envId, prefix: 'mockora:test-s' });
    assert.equal(await a.ready(), true);
    assert.equal(await b.ready(), true);
    // Drain any leftover counter from a prior run
    for (let i = 0; i < 8; i += 1) await a.release();
  });

  after(async () => {
    await a?.close();
    await b?.close();
  });

  it('enforces a cluster-wide concurrent stream limit', async () => {
    assert.equal(await a.tryAcquire(2), 'ok');
    assert.equal(await b.tryAcquire(2), 'ok');
    assert.equal(await a.tryAcquire(2), 'limit');
    await b.release();
    assert.equal(await a.tryAcquire(2), 'ok');
    await a.release();
    await a.release();
  });

  it('fail-closes when Redis is down', async () => {
    const broken = new RedisSharedSseGate({
      url: 'redis://127.0.0.1:1',
      environmentId: `sdown-${randomUUID()}`,
      prefix: 'mockora:test-s',
      commandTimeoutMs: 50
    });
    await assert.rejects(() => broken.tryAcquire(1), (err: unknown) => {
      assert.ok(err instanceof AuthorityUnavailableError);
      return true;
    });
    await broken.close();
  });
});
