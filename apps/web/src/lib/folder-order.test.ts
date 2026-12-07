import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EnvironmentDefinition } from '@mockora/shared';
import {
  decodeFolderDrag,
  encodeFolderDrag,
  FOLDER_DRAG_TYPE,
  isFolderDrag,
  moveFolderBy,
  orderFolders,
  planFolderDrop,
  rollbackFolderOrder
} from './folder-order.js';

const ids = ['a', 'b', 'c'];

describe('folder reorder (FD-1..FD-6, X30)', () => {
  it('FD-2: folder drags use their own type, never text/plain', () => {
    assert.equal(FOLDER_DRAG_TYPE, 'application/x-mockora-folder');
    assert.equal(isFolderDrag([FOLDER_DRAG_TYPE]), true);
    assert.equal(isFolderDrag(['text/plain']), false);
    assert.equal(isFolderDrag(undefined), false);
    const raw = encodeFolderDrag({ envId: 'e1', folderId: 'b' });
    assert.deepEqual(decodeFolderDrag(raw), { envId: 'e1', folderId: 'b' });
    assert.equal(decodeFolderDrag('e1'), null);
    assert.equal(decodeFolderDrag('{"envId":1}'), null);
  });

  it('FD-2: a drop inside the same environment moves the folder to the target slot', () => {
    assert.deepEqual(planFolderDrop({ envId: 'e1', folderId: 'c' }, { envId: 'e1', folderId: 'a' }, ids), ['c', 'a', 'b']);
    assert.deepEqual(planFolderDrop({ envId: 'e1', folderId: 'a' }, { envId: 'e1', folderId: 'c' }, ids), ['b', 'c', 'a']);
  });

  it('FD-3: drops on another environment, on itself, or unknown folders change nothing', () => {
    assert.equal(planFolderDrop({ envId: 'e1', folderId: 'a' }, { envId: 'e2', folderId: 'b' }, ids), null);
    assert.equal(planFolderDrop({ envId: 'e1', folderId: 'a' }, { envId: 'e1', folderId: 'a' }, ids), null);
    assert.equal(planFolderDrop({ envId: 'e1', folderId: 'x' }, { envId: 'e1', folderId: 'a' }, ids), null);
    assert.equal(planFolderDrop(null, { envId: 'e1', folderId: 'a' }, ids), null);
  });

  it('FD-6 / X30: move up / move down match the drag result and stop at the ends', () => {
    assert.deepEqual(moveFolderBy(ids, 'b', -1), ['b', 'a', 'c']);
    assert.deepEqual(moveFolderBy(ids, 'b', 1), ['a', 'c', 'b']);
    assert.equal(moveFolderBy(ids, 'a', -1), null);
    assert.equal(moveFolderBy(ids, 'c', 1), null);
    assert.equal(moveFolderBy(ids, 'zz', 1), null);
    // keyboard and drag agree
    assert.deepEqual(moveFolderBy(ids, 'c', -1), planFolderDrop({ envId: 'e', folderId: 'c' }, { envId: 'e', folderId: 'b' }, ids));
  });

  it('FD-1: array order wins and sortOrder is rewritten 0..n-1', () => {
    const folders = [
      { id: 'a', name: 'A', sortOrder: 7 },
      { id: 'b', name: 'B', sortOrder: 3 },
      { id: 'c', name: 'C', sortOrder: 0 }
    ];
    assert.deepEqual(orderFolders(folders, ['c', 'a', 'b', 'gone']), [
      { id: 'c', name: 'C', sortOrder: 0 },
      { id: 'a', name: 'A', sortOrder: 1 },
      { id: 'b', name: 'B', sortOrder: 2 }
    ]);
  });

  it('FD-5: a failed save rolls back only the folder order', () => {
    const before = [{ id: 'a', name: 'A', sortOrder: 0 }, { id: 'b', name: 'B', sortOrder: 1 }];
    const current = [
      {
        id: 'e1',
        name: 'renamed meanwhile',
        version: 9,
        routes: [{ id: 'r-new' }],
        folders: [{ id: 'b', name: 'B', sortOrder: 0 }, { id: 'a', name: 'A', sortOrder: 1 }]
      },
      { id: 'e2', name: 'other', folders: [] }
    ] as unknown as EnvironmentDefinition[];
    const after = rollbackFolderOrder(current, 'e1', before);
    assert.deepEqual(after[0]!.folders, before);
    assert.equal(after[0]!.name, 'renamed meanwhile');
    assert.equal(after[0]!.version, 9);
    assert.deepEqual(after[0]!.routes, [{ id: 'r-new' }]);
    assert.equal(after[1], current[1]);
  });
});

describe('U6: renameFolder', () => {
  it('renames one folder, keeps id and order; blank or unchanged is a no-op', async () => {
    const { renameFolder } = await import('./folder-order');
    const folders = [
      { id: 'a', name: 'Orders', sortOrder: 0 },
      { id: 'b', name: 'Users', sortOrder: 1 }
    ];
    assert.deepEqual(renameFolder(folders, 'b', '  People '), [folders[0], { id: 'b', name: 'People', sortOrder: 1 }]);
    assert.equal(renameFolder(folders, 'b', '   '), null);
    assert.equal(renameFolder(folders, 'b', 'Users'), null);
    assert.equal(renameFolder(folders, 'zz', 'X'), null);
  });
});
