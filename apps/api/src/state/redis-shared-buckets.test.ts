/**
 * Redis shared CRUD bucket tests (MOCKORA_TEST_REDIS_URL).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { AuthorityUnavailableError } from '@mockora/runtime';
import { RedisSharedBucketStore } from './redis-shared-buckets.js';

const URL_ = process.env.MOCKORA_TEST_REDIS_URL || process.env.REDIS_URL || '';
const skip = !URL_ && 'MOCKORA_TEST_REDIS_URL not set';

describe('RedisSharedBucketStore', { skip: Boolean(skip) }, () => {
  const envId = `buckets-${randomUUID()}`;
  let a: RedisSharedBucketStore;
  let b: RedisSharedBucketStore;

  before(async () => {
    a = new RedisSharedBucketStore({ url: URL_, environmentId: envId, prefix: 'mockora:test-b' });
    b = new RedisSharedBucketStore({ url: URL_, environmentId: envId, prefix: 'mockora:test-b' });
    assert.equal(await a.ready(), true);
    assert.equal(await b.ready(), true);
    await a.seed({}, { force: true });
  });

  after(async () => {
    await a?.close();
    await b?.close();
  });

  it('POST on A is visible to GET on B', async () => {
    await a.seed({ users: [] }, { force: true });
    const created = await a.handle('users', { method: 'POST', body: { name: 'Ada' } });
    assert.equal(created.statusCode, 201);
    const id = (created.body as { id: string }).id;

    const listed = await b.handle('users', { method: 'GET' });
    assert.equal(listed.statusCode, 200);
    assert.equal((listed.body as unknown[]).length, 1);

    const one = await b.handle('users', { method: 'GET', id });
    assert.equal(one.statusCode, 200);
    assert.equal((one.body as { name: string }).name, 'Ada');
  });

  it('seed without force preserves live mutations; force reseeds', async () => {
    await a.seed({ users: [{ id: 'seed-1', name: 'Seed' }] }, { force: true });
    await a.handle('users', { method: 'POST', body: { name: 'Live' } });
    await b.seed({ users: [{ id: 'other', name: 'Other' }] }, { force: false });
    const kept = await a.handle('users', { method: 'GET' });
    assert.equal((kept.body as unknown[]).length, 2);

    await b.seed({ users: [{ id: 'reset', name: 'Reset' }] }, { force: true });
    const after = await a.handle('users', { method: 'GET' });
    assert.deepEqual(after.body, [{ id: 'reset', name: 'Reset' }]);
  });

  it('fail-closes when Redis is down', async () => {
    const broken = new RedisSharedBucketStore({
      url: 'redis://127.0.0.1:1',
      environmentId: `bdown-${randomUUID()}`,
      prefix: 'mockora:test-b',
      commandTimeoutMs: 50
    });
    await assert.rejects(() => broken.handle('users', { method: 'GET' }), (err: unknown) => {
      assert.ok(err instanceof AuthorityUnavailableError);
      return true;
    });
    await broken.close();
  });
});
