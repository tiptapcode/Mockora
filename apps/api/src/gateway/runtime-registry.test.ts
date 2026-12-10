/**
 * Explicit stop clears every pod's registration, not only the caller.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { RuntimeRegistry } from './runtime-registry.js';

const URL_ = process.env.MOCKORA_TEST_REDIS_URL || process.env.REDIS_URL || '';
const skip = !URL_ && 'MOCKORA_TEST_REDIS_URL not set';

describe('RuntimeRegistry unregister', { skip: Boolean(skip) }, () => {
  const opened: RuntimeRegistry[] = [];
  const previousRedis = process.env.REDIS_URL;
  const previousPod = process.env.POD_NAME;

  after(async () => {
    for (const registry of opened) await registry.close();
    if (previousRedis === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = previousRedis;
    if (previousPod === undefined) delete process.env.POD_NAME;
    else process.env.POD_NAME = previousPod;
  });

  function registry(pod: string) {
    process.env.POD_NAME = pod;
    process.env.REDIS_URL = URL_;
    const created = new RuntimeRegistry();
    created.multiMember = true;
    opened.push(created);
    return created;
  }

  it('drops every member and tells the other pod to stop', async () => {
    const envId = randomUUID();
    const a = registry('pod-stop-a');
    const b = registry('pod-stop-b');
    await a.start();
    await b.start();
    await a.register(envId, 4101);
    await b.register(envId, 4102);
    assert.equal((await a.resolveAll(envId)).length, 2);
    assert.equal(await a.isDesired(envId), true);

    const stopped = new Promise<string>((resolve) => {
      b.onControl((msg) => {
        if (msg.type === 'stop' && msg.environmentId === envId) resolve(msg.from);
      });
    });
    await a.unregister(envId);
    assert.equal(await stopped, a.podId);
    assert.deepEqual(await b.resolveAll(envId), []);
    assert.equal(await b.isDesired(envId), false);
  });
});
