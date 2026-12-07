import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDefaultEnvironment, normalizeEnvironment, normalizeFolders, type FolderDefinition } from './index.js';

describe('folder shape validation (CM-2, FD-1)', () => {
  it('CM-2: malformed entries, extra fields and duplicate ids never pass through', () => {
    const input = [
      { id: 'a', name: 'A', sortOrder: 9, extra: '<script>' },
      null,
      'b',
      42,
      { id: '', name: 'empty id' },
      { id: '   ', name: 'blank id' },
      { id: 7, name: 'numeric id' },
      { id: 'c' },
      { id: 'd', name: { nested: true } },
      { id: 'a', name: 'duplicate of a' },
      { id: 'e', name: 'E', sortOrder: -5 }
    ] as unknown as FolderDefinition[];
    assert.deepEqual(normalizeFolders(input), [
      { id: 'a', name: 'A', sortOrder: 0 },
      { id: 'e', name: 'E', sortOrder: 1 }
    ]);
  });

  it('CM-2: anything but an array becomes an empty list', () => {
    for (const bad of [undefined, null, {}, 'folders', 3] as unknown[]) {
      assert.deepEqual(normalizeFolders(bad as FolderDefinition[]), []);
    }
  });

  it('FD-1 / CM-2: environment normalization applies the same rules', () => {
    const env = normalizeEnvironment({
      ...createDefaultEnvironment({ name: 'F' }),
      folders: [
        { id: 'x', name: 'X', sortOrder: 3 },
        { id: 'x', name: 'dup', sortOrder: 0 },
        { name: 'no id' }
      ] as unknown as FolderDefinition[]
    });
    assert.deepEqual(env.folders, [{ id: 'x', name: 'X', sortOrder: 0 }]);
  });
});
