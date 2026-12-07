/**
 * A2 / E4 lease unit tests against a real Redis (MOCKORA_TEST_REDIS_URL).
 * Short TTLs keep them fast; the HTTP suite runs the real 10 s / 3 s values.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import { EnvLeaseManager, LeaseHeldError } from './env-lease.js';
import { gatedDescribe } from '../../test/gate.mjs';

const URL_ = process.env.MOCKORA_TEST_REDIS_URL || '';
const skip = !URL_ && 'MOCKORA_TEST_REDIS_URL not set';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fast = { ttlMs: 800, renewMs: 200, fenceMarginMs: 300 };

gatedDescribe('EnvLeaseManager (A2 / E4)', skip, () => {
  const managers: EnvLeaseManager[] = [];
  const redis = URL_ ? new Redis(URL_) : null;
  function manager(url = URL_, opts = fast) {
    const m = new EnvLeaseManager(opts);
    m.connect(url);
    managers.push(m);
    return m;
  }
  after(async () => {
    for (const m of managers) await m.close();
    redis?.disconnect();
  });

  it('one holder at a time; tokens increase; release frees it', async () => {
    const env = randomUUID();
    const a = manager();
    const b = manager();
    await Promise.all([a.ready(), b.ready()]);
    const first = await a.acquire(env);
    await assert.rejects(b.acquire(env), (err: unknown) => {
      assert.ok(err instanceof LeaseHeldError);
      assert.equal(err.holder.instanceId, a.instanceId);
      assert.equal(err.holder.token, first.token);
      return true;
    });
    assert.equal(a.isServing(env), true);
    assert.equal(b.isServing(env), false);
    await a.release(env);
    const second = await b.acquire(env);
    assert.ok(second.token > first.token, 'fencing token grows');
    assert.equal(a.isServing(env), false);
  });

  it('N-7: wall-clock jumps neither extend nor cut the local lease (monotonic clock)', async () => {
    const env = randomUUID();
    const a = manager(URL_, { ...fast, renewMs: 60_000 }); // no renew: only the deadline counts
    await a.ready();
    await a.acquire(env);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 3_600_000; // NTP step forward one hour
      assert.equal(a.isServing(env), true, 'a forward step does not fence early');
      Date.now = () => realNow() - 3_600_000; // and backwards one hour
      await wait(fast.ttlMs);
      assert.equal(a.isServing(env), false, 'a backward step does not extend serving past TTL - margin');
    } finally {
      Date.now = realNow;
    }
  });

  it('renewal keeps the lease well past its TTL', async () => {
    const env = randomUUID();
    const a = manager();
    const b = manager();
    await Promise.all([a.ready(), b.ready()]);
    await a.acquire(env);
    await wait(fast.ttlMs * 3);
    assert.equal(a.isServing(env), true);
    await assert.rejects(b.acquire(env), LeaseHeldError);
  });

  it('a renew that finds someone else holding the key fences at once', async () => {
    const env = randomUUID();
    const a = manager();
    await a.ready();
    const lost: string[] = [];
    a.onLost((id, reason) => lost.push(`${id}:${reason}`));
    await a.acquire(env);
    await redis!.set(`mockora:lease:${env}`, 'intruder|999', 'PX', 5000);
    await wait(fast.renewMs * 2);
    assert.deepEqual(lost, [`${env}:lease_lost`]);
    assert.equal(a.isServing(env), false);
    // release must not delete a key it no longer owns
    await a.release(env);
    assert.equal(await redis!.get(`mockora:lease:${env}`), 'intruder|999');
  });

  it('EN-41: partitioned from Redis, the owner fences at TTL - margin, before the key expires', async () => {
    const env = randomUUID();
    const target = new URL(URL_);
    const sockets = new Set<Socket>();
    const proxy: Server = createServer((client) => {
      const up = connect(Number(target.port || 6379), target.hostname);
      sockets.add(client).add(up);
      client.pipe(up).pipe(client);
      const end = () => {
        client.destroy();
        up.destroy();
      };
      for (const s of [client, up]) {
        s.on('error', end);
        s.on('close', end);
      }
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const port = (proxy.address() as { port: number }).port;
    const a = manager(`redis://127.0.0.1:${port}`);
    await a.ready();
    let fencedAt = 0;
    let pttlAtFence = -2;
    a.onLost(() => {
      fencedAt = Date.now();
      void redis!.pttl(`mockora:lease:${env}`).then((t) => (pttlAtFence = t));
    });
    const { token } = await a.acquire(env);
    await wait(fast.renewMs + 50);
    const cutAt = Date.now();
    proxy.close();
    for (const s of sockets) s.destroy();
    while (!fencedAt && Date.now() - cutAt < 3000) await wait(10);
    assert.ok(fencedAt, 'fenced');
    assert.equal(a.isServing(env), false);
    assert.ok(fencedAt - cutAt <= fast.ttlMs - fast.fenceMarginMs + 50, `fenced after ${fencedAt - cutAt} ms`);
    await wait(30);
    assert.ok(pttlAtFence > 0, `lease still live (${pttlAtFence} ms) when the owner fenced`);
    // the next owner can only win after the key expires, with a newer token
    const b = manager();
    await b.ready();
    await assert.rejects(b.acquire(env), LeaseHeldError);
    await wait(fast.ttlMs);
    const next = await b.acquire(env);
    assert.ok(next.token > token);
  });

  it('without Redis every acquire succeeds locally (desktop / single instance)', async () => {
    const m = new EnvLeaseManager();
    assert.equal(m.enabled, false);
    const env = randomUUID();
    assert.ok((await m.acquire(env)).token >= 1);
    assert.equal(m.isServing(env), true);
    assert.equal(await m.holder(env), null);
  });
});
