/**
 * Redis shared journal tests (MOCKORA_TEST_REDIS_URL).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { AuthorityUnavailableError } from '@mockora/runtime';
import { RedisSharedJournal } from './redis-shared-journal.js';

const URL_ = process.env.MOCKORA_TEST_REDIS_URL || process.env.REDIS_URL || '';
const skip = !URL_ && 'MOCKORA_TEST_REDIS_URL not set';

function capture(path = '/v1/orders', method = 'POST') {
  return {
    method,
    originalUrl: path,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"ok":true}'),
    matchedBy: 'route' as const,
    matchedRouteId: 'r1',
    idempotentReplay: false,
    status: 200
  };
}

describe('RedisSharedJournal', { skip: Boolean(skip) }, () => {
  const envId = `journal-${randomUUID()}`;
  let a: RedisSharedJournal;
  let b: RedisSharedJournal;

  before(async () => {
    a = new RedisSharedJournal({ url: URL_, environmentId: envId, prefix: 'mockora:test-j' });
    b = new RedisSharedJournal({ url: URL_, environmentId: envId, prefix: 'mockora:test-j' });
    assert.equal(await a.ready(), true);
    assert.equal(await b.ready(), true);
    await a.reset();
  });

  after(async () => {
    await a?.close();
    await b?.close();
  });

  it('append on A is visible to verify/list on B with global seq order', async () => {
    await a.reset();
    const e1 = await a.append(capture('/one'));
    const e2 = await b.append(capture('/two'));
    assert.equal(e1.seq, 1);
    assert.equal(e2.seq, 2);
    assert.equal(e1.epoch, e2.epoch);

    const listed = await b.page({ limit: 10 });
    assert.equal(listed.entries.length, 2);
    assert.deepEqual(
      listed.entries.map((e) => e.path),
      ['/one', '/two']
    );

    const v = await a.verify({ path: '/one', count: { exactly: 1 } });
    assert.equal(v.ok, true);
    assert.equal(v.actualCount, 1);
  });

  it('fail-closes verify when Redis is down', async () => {
    const broken = new RedisSharedJournal({
      url: 'redis://127.0.0.1:1',
      environmentId: `jdown-${randomUUID()}`,
      prefix: 'mockora:test-j',
      commandTimeoutMs: 50
    });
    await assert.rejects(() => broken.verify({ path: '/x', count: 1 }), (err: unknown) => {
      assert.ok(err instanceof AuthorityUnavailableError);
      return true;
    });
    await broken.close();
  });
});
