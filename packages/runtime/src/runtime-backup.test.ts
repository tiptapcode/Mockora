import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  type EnvironmentDefinition
} from '@mockora/shared';
import { JournalEpochChangedError } from './journal.js';
import { MockServer, type MockServerOptions } from './mock-server.js';
import { FileRuntimeBackend, type RuntimeBackend } from './runtime-backup.js';
import { freePort } from './free-port.test-util.js';

// generated per run: no credential-shaped literals in the repo
const FAKE_BEARER = `tok_${randomBytes(12).toString('hex')}`;
const FAKE_QUERY_TOKEN = randomBytes(8).toString('hex');
const FAKE_COOKIE = randomBytes(8).toString('hex');

let dir = '';
const nextPort = () => freePort();

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'mockora-rb-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const caps = { maxEntries: 10_000, maxBytes: 64 * 1024 * 1024 };

function env(id: string, p: number, partial: Partial<EnvironmentDefinition> = {}) {
  return createDefaultEnvironment({
    id,
    port: p,
    hostname: '127.0.0.1',
    cors: false,
    routes: [
      createDefaultRoute({
        method: 'POST',
        path: '/v1/orders',
        responseMode: 'sequential',
        sequenceEnd: 'loop',
        responses: ['1', '2', '3'].map((b) =>
          createDefaultResponse({ body: b, isDefault: false, headers: [{ key: 'Content-Type', value: 'text/plain' }] })
        )
      })
    ],
    ...partial
  });
}

async function run(e: EnvironmentDefinition, backend: RuntimeBackend, fn: (s: MockServer) => Promise<void>, opts: MockServerOptions = {}) {
  const s = new MockServer(e, { runtimeBackend: backend, ...opts });
  await s.start();
  try {
    await fn(s);
  } finally {
    await s.stop();
  }
}

/** A "crash": the server stops listening without the clean-shutdown flush. */
async function crash(s: MockServer) {
  (s as unknown as { backup: { stop(): void } | null }).backup?.stop();
  (s as unknown as { backup: unknown }).backup = null;
  await s.stop();
}

const placeOrder = (p: number, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${p}/v1/orders?token=${FAKE_QUERY_TOKEN}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${FAKE_BEARER}`, ...headers },
    body: '{"amount":50000}'
  }).then((r) => r.text());

describe('§14.5 runtime state backup (desktop files)', () => {
  it('B1 / B2 / B3 / B12: after a restart exactly/atMost are 409; atLeast+allowRestored passes as restored', async () => {
    const backend = new FileRuntimeBackend(dir, caps);
    const e = env('env-rb-b1', await nextPort());
    const s1 = new MockServer(e, { runtimeBackend: backend, backupIntervalMs: 50 });
    await s1.start();
    await placeOrder(e.port);
    await new Promise((r) => setTimeout(r, 150)); // one flush
    await placeOrder(e.port); // within 2 s of the kill: not flushed
    await crash(s1);
    const p2 = await nextPort();
    await run({ ...e, port: p2 }, backend, async (s2) => {
      await assert.rejects(() => s2.verify({ path: '/v1/orders', count: { exactly: 2 } }), JournalEpochChangedError); // B1
      await assert.rejects(() => s2.verify({ path: '/v1/orders', count: { atMost: 5 } }), JournalEpochChangedError);
      // B3: atMost (and exactly) across a restart stay 409 even with allowRestored
      await assert.rejects(() => s2.verify({ path: '/v1/orders', count: { atMost: 5 }, allowRestored: true }), JournalEpochChangedError);
      await assert.rejects(() => s2.verify({ path: '/v1/orders', count: { exactly: 1 }, allowRestored: true }), JournalEpochChangedError);
      const b2 = await s2.verify({ path: '/v1/orders', count: { atLeast: 1 }, allowRestored: true });
      assert.equal(b2.ok, true);
      assert.equal(b2.source, 'restored');
      const listed = (await s2.listRequests()).requests;
      assert.equal(listed.length, 1, 'only the flushed entry came back');
      assert.equal(listed[0]!.restored, true);
      assert.equal(listed[0]!.epoch, s1.journalEpoch, 'B12: original epoch');
      assert.notEqual(s2.journalEpoch, s1.journalEpoch);
    });
  });

  it('B4: restore off (default): sequences and scenarios reset after a restart', async () => {
    const backend = new FileRuntimeBackend(dir, caps);
    const e = env('env-rb-b4', await nextPort());
    await run(e, backend, async () => {
      assert.equal(await placeOrder(e.port), '1');
      assert.equal(await placeOrder(e.port), '2');
    });
    const p2 = await nextPort();
    await run({ ...e, port: p2 }, backend, async () => {
      assert.equal(await placeOrder(p2), '1');
    });
  });

  it('B5: restoreRuntimeState: true restores the position under a new epoch', async () => {
    const backend = new FileRuntimeBackend(dir, caps);
    const e = env('env-rb-b5', await nextPort(), { restoreRuntimeState: true });
    let epoch1 = '';
    await run(e, backend, async (s) => {
      epoch1 = s.sessionEpoch;
      assert.equal(await placeOrder(e.port), '1');
      assert.equal(await placeOrder(e.port), '2');
    });
    const p2 = await nextPort();
    await run({ ...e, port: p2 }, backend, async (s) => {
      assert.notEqual(s.sessionEpoch, epoch1);
      assert.equal(await placeOrder(p2), '3');
    });
  });

  it('B6: a corrupt state.json / requests.jsonl is renamed .corrupt and startup works with a warning', async () => {
    const backend = new FileRuntimeBackend(dir, caps);
    const e = env('env-rb-b6', await nextPort());
    await run(e, backend, async () => {
      await placeOrder(e.port);
    });
    const d = path.join(dir, 'runtime', e.id);
    await writeFile(path.join(d, 'state.json'), '{not json');
    await writeFile(path.join(d, 'requests.jsonl'), '{"id":1}\n');
    const warnings: string[] = [];
    const p2 = await nextPort();
    await run(
      { ...e, port: p2 },
      backend,
      async (s) => {
        assert.equal(await placeOrder(p2), '1');
        assert.equal((await s.listRequests()).requests.filter((x) => x.restored).length, 0);
      },
      { onWarning: (code, msg) => warnings.push(`${code}:${msg}`) }
    );
    const files = await readdir(d);
    assert.ok(files.includes('state.json.corrupt'));
    assert.ok(files.includes('requests.jsonl.corrupt'));
    assert.equal(warnings.filter((w) => w.startsWith('backup_corrupt')).length, 2);
  });

  it('B7 / RB-9: reset, then crash straight away: nothing comes back', async () => {
    const backend = new FileRuntimeBackend(dir, caps);
    const e = env('env-rb-b7', await nextPort(), { restoreRuntimeState: true });
    const s1 = new MockServer(e, { runtimeBackend: backend, backupIntervalMs: 20 });
    await s1.start();
    await placeOrder(e.port);
    await placeOrder(e.port);
    await new Promise((r) => setTimeout(r, 100));
    await s1.resetJournal();
    await s1.resetScenarios();
    await crash(s1);
    const p2 = await nextPort();
    await run({ ...e, port: p2 }, backend, async (s2) => {
      assert.equal((await s2.listRequests()).total, 0);
      assert.equal(await placeOrder(p2), '1', 'sequence state was cleared too');
    });
  });

  it('B9: backups hold no unredacted secrets and the files are mode 0600', async () => {
    const backend = new FileRuntimeBackend(dir, caps);
    const e = env('env-rb-b9', await nextPort(), { restoreRuntimeState: true });
    await run(e, backend, async () => {
      await placeOrder(e.port, { cookie: `session=${FAKE_COOKIE}` });
    });
    const d = path.join(dir, 'runtime', e.id);
    for (const f of ['requests.jsonl', 'state.json']) {
      const st = await stat(path.join(d, f));
      assert.equal(st.mode & 0o777, 0o600, f);
      const text = await readFile(path.join(d, f), 'utf8');
      for (const secret of [FAKE_BEARER, FAKE_QUERY_TOKEN, FAKE_COOKIE]) assert.ok(!text.includes(secret), `${f} leaks ${secret}`);
    }
  });

  it('B10: deleting an environment removes its backup', async () => {
    const backend = new FileRuntimeBackend(dir, caps);
    const e = env('env-rb-b10', await nextPort());
    await run(e, backend, async () => {
      await placeOrder(e.port);
    });
    await backend.remove(e.id);
    await assert.rejects(stat(path.join(dir, 'runtime', e.id)));
  });

  it('B11: at the cap the backup stays within the caps and compaction runs', async () => {
    const small = { maxEntries: 20, maxBytes: 64 * 1024 * 1024 };
    const backend = new FileRuntimeBackend(dir, small);
    const e = env('env-rb-b11', await nextPort());
    await run(
      e,
      backend,
      async (s) => {
        for (let i = 0; i < 100; i += 1) {
          await placeOrder(e.port);
          if (i % 10 === 9) await s.flushBackup();
        }
        await s.flushBackup();
        const lines = (await readFile(path.join(dir, 'runtime', e.id, 'requests.jsonl'), 'utf8')).split('\n').filter(Boolean);
        assert.ok(lines.length <= 30, `jsonl has ${lines.length} lines (cap 20, compaction at 1.5x)`);
        assert.equal((await s.listRequests()).total, 20);
      },
      { journalLimits: { maxEntries: 20 } }
    );
  });

  it('B8 / RB-5: a failing backend never blocks serving or verify; flush errors are logged', async () => {
    const failing: RuntimeBackend = {
      kind: 'redis',
      load: async () => {
        throw new Error('ECONNREFUSED');
      },
      writeMeta: async () => {
        throw new Error('ECONNREFUSED');
      },
      appendEntries: async () => {
        throw new Error('ECONNREFUSED');
      },
      writeState: async () => {
        throw new Error('ECONNREFUSED');
      },
      clearJournal: async () => undefined,
      clearState: async () => {
        throw new Error('ECONNREFUSED');
      },
      remove: async () => undefined
    };
    const warnings: string[] = [];
    const e = env('env-rb-b8', await nextPort());
    await run(
      e,
      failing,
      async (s) => {
        assert.equal(await placeOrder(e.port), '1');
        assert.equal((await s.verify({ path: '/v1/orders', count: 1 })).ok, true);
        await s.flushBackup();
      },
      { onWarning: (code) => warnings.push(code) }
    );
    assert.ok(warnings.includes('backup_restore_failed'));
    assert.ok(warnings.includes('backup_flush_failed'));
  });
});
