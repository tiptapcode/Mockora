import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CassetteInteraction } from '@mockora/shared';
import { CassetteFileCorruptError, FileCassetteStore } from './cassette-store.js';

function entry(sequence: number): CassetteInteraction {
  return {
    id: `txn_${sequence}`,
    sequence,
    state_required: '',
    state_next: '',
    recordedAt: new Date(0).toISOString(),
    request: { method: 'GET', path: `/p/${sequence}`, headers: {}, body_hash: 'empty' },
    response: { status: 200, headers: {}, body: 'ok', bodyEncoding: 'utf8' }
  };
}

describe('FileCassetteStore (A1 file mode)', () => {
  it('appends JSONL in order under one queue, 0600, and reloads it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mk-cas-'));
    const store = new FileCassetteStore(dir);
    await Promise.all([1, 2, 3, 5, 4].map((n) => store.append('env-a', entry(n))));
    const file = store.fileFor('env-a');
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 5);
    assert.deepEqual(lines.map((l) => JSON.parse(l).sequence), [1, 2, 3, 5, 4]);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    const doc = await store.load('env-a');
    assert.deepEqual(doc.interactions.map((i) => i.sequence), [1, 2, 3, 4, 5]);
  });

  it('P-5: unsafe environment ids are rejected', async () => {
    const store = new FileCassetteStore(await mkdtemp(path.join(tmpdir(), 'mk-cas-')));
    await assert.rejects(() => store.append('../evil', entry(1)));
    assert.throws(() => store.fileFor('a/b'));
  });

  it('X18 / P-6: a torn last line is cut off and kept as .torn-*', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mk-cas-'));
    const store = new FileCassetteStore(dir);
    await store.append('env-t', entry(1));
    await store.append('env-t', entry(2));
    await appendFile(store.fileFor('env-t'), '{"id":"txn_3","seq');
    const doc = await store.load('env-t');
    assert.equal(doc.interactions.length, 2);
    assert.ok((await readdir(dir)).some((f) => f.startsWith('env-t.jsonl.torn-')));
    await store.append('env-t', entry(3));
    assert.equal((await store.load('env-t')).interactions.length, 3);
  });

  it('P-6: a corrupt middle line fails loudly instead of dropping data', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mk-cas-'));
    const store = new FileCassetteStore(dir);
    await writeFile(
      store.fileFor('env-c'),
      `${JSON.stringify(entry(1))}\nnot json\n${JSON.stringify(entry(2))}\n`
    );
    await assert.rejects(() => store.load('env-c'), CassetteFileCorruptError);
  });

  it('replace goes through a temp file + rename; clear removes the file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mk-cas-'));
    const store = new FileCassetteStore(dir);
    await store.append('env-r', entry(1));
    await store.replace('env-r', { version: 1, interactions: [entry(7), entry(9)] });
    assert.deepEqual((await store.load('env-r')).interactions.map((i) => i.sequence), [7, 9]);
    assert.ok(!(await readdir(dir)).some((f) => f.endsWith('.tmp')));
    await store.clear('env-r');
    assert.equal((await store.load('env-r')).interactions.length, 0);
    await store.clear('env-r'); // idempotent
  });
});
