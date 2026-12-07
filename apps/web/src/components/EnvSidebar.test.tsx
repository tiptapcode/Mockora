import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createDefaultEnvironment, type EnvironmentDefinition } from '@mockora/shared';
import { FOLDER_DRAG_TYPE } from '../lib/folder-order';
import { setupDom } from '../test/dom';

/**
 * FD-2 / FD-3 / FD-6 / X30 at the component level: the real EnvSidebar,
 * driven with DOM drag and keyboard events (the helpers have their own unit
 * tests in folder-order.test.ts).
 */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let EnvSidebar: typeof import('./EnvSidebar').EnvSidebar;

const folders = [
  { id: 'f1', name: 'One', sortOrder: 0 },
  { id: 'f2', name: 'Two', sortOrder: 1 },
  { id: 'f3', name: 'Three', sortOrder: 2 }
];

function envs(): EnvironmentDefinition[] {
  return [
    createDefaultEnvironment({ id: 'A', name: 'Alpha', folders: folders.map((f) => ({ ...f })) }),
    createDefaultEnvironment({ id: 'B', name: 'Beta', folders: [{ id: 'g1', name: 'Other', sortOrder: 0 }] })
  ];
}

function renderSidebar(extra: Record<string, unknown> = {}) {
  const calls = { folders: [] as [string, string[]][], envs: [] as string[][], renames: [] as string[][] };
  const environments = envs();
  const noop = () => undefined;
  const view = h.mount(
    <EnvSidebar
      environments={environments}
      statuses={[]}
      selectedEnvId="A"
      selectedRouteId={null}
      selectedProtocol={null}
      selectedProtocolItemId={null}
      selectedWorkspace={null}
      selectedEnv={environments[0]!}
      onSelectEnv={noop}
      onSelectRoute={noop}
      onSelectProtocol={noop}
      onAddRoute={noop}
      onAddProtocol={noop}
      onAddFolder={noop}
      onDeleteFolder={noop}
      onReorderFolders={(envId, ids) => calls.folders.push([envId, ids])}
      onDeleteEnv={noop}
      onRenameEnv={noop}
      onReorderEnvs={(ids) => calls.envs.push(ids)}
      onDuplicateRoute={noop}
      onToggleRoute={noop}
      onDeleteRoute={noop}
      onCopyRoutePath={noop}
      onCopyRouteCurl={noop}
      onOpenSearchHit={noop}
      onRenameFolder={(envId, folderId, name) => calls.renames.push([envId, folderId, name])}
      {...extra}
    />
  );
  const row = (name: string) => {
    const el = view.container.querySelector(`[aria-label="Folder ${name}"]`);
    assert.ok(el, `folder row ${name} rendered`);
    return el;
  };
  const block = (id: string) => {
    const el = view.container.querySelector(`[data-folder-id="${id}"]`);
    assert.ok(el, `folder block ${id} rendered`);
    return el;
  };
  return { view, calls, row, block };
}

describe('EnvSidebar folder reorder (FD-2, FD-3, FD-6, X30)', () => {
  before(async () => {
    h = await setupDom();
    ({ EnvSidebar } = await import('./EnvSidebar'));
  });
  after(() => h.close());

  it('FD-6 / X30: Alt+ArrowDown / Alt+ArrowUp on a focused folder reorders it; plain arrows do nothing', () => {
    const { view, calls, row } = renderSidebar();
    try {
      assert.equal(row('One').getAttribute('tabindex'), '0', 'folder rows are focusable in the selected env');
      h.key(row('One'), { key: 'ArrowDown' });
      assert.deepEqual(calls.folders, [], 'no reorder without Alt');
      const ev = h.key(row('One'), { key: 'ArrowDown', altKey: true });
      assert.equal(ev.defaultPrevented, true);
      h.key(row('Three'), { key: 'ArrowUp', altKey: true });
      h.key(row('One'), { key: 'ArrowUp', altKey: true }); // already first: no-op
      assert.deepEqual(calls.folders, [
        ['A', ['f2', 'f1', 'f3']],
        ['A', ['f1', 'f3', 'f2']]
      ]);
    } finally {
      view.unmount();
    }
  });

  it('FD-6: Move up / Move down buttons, disabled at the ends', () => {
    const { view, calls } = renderSidebar();
    try {
      const btn = (label: string) => view.container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
      assert.equal(btn('Move folder One up').disabled, true);
      assert.equal(btn('Move folder Three down').disabled, true);
      h.click(btn('Move folder Two up'));
      h.click(btn('Move folder Two down'));
      assert.deepEqual(calls.folders, [
        ['A', ['f2', 'f1', 'f3']],
        ['A', ['f1', 'f3', 'f2']]
      ]);
    } finally {
      view.unmount();
    }
  });

  it('FD-2: dragging a folder onto another reorders folders and never the environments', () => {
    const { view, calls, row, block } = renderSidebar();
    try {
      assert.equal(row('Three').getAttribute('draggable'), 'true');
      const dt = new h.FakeDataTransfer();
      h.drag(row('Three'), 'dragstart', dt);
      assert.deepEqual(dt.types, [FOLDER_DRAG_TYPE], 'own data type, no text/plain for the env-row drop');
      assert.equal(dt.effectAllowed, 'move');
      const over = h.drag(block('f1'), 'dragover', dt);
      assert.equal(over.defaultPrevented, true, 'a folder of the same env accepts the drop');
      assert.match(block('f1').className, /is-drop-target/);
      h.drag(block('f1'), 'drop', dt);
      assert.deepEqual(calls.folders, [['A', ['f3', 'f1', 'f2']]]);
      assert.deepEqual(calls.envs, [], 'the folder drag did not reach the environment rows');
    } finally {
      view.unmount();
    }
  });

  it('FD-2: an environment-row drag over a folder stays an environment drag', () => {
    const { view, calls, block } = renderSidebar();
    try {
      const dt = new h.FakeDataTransfer();
      dt.setData('text/plain', 'B'); // what an environment row puts on the drag
      h.drag(block('f2'), 'dragover', dt);
      assert.doesNotMatch(block('f2').className, /is-drop-target/, 'the folder does not light up');
      h.drag(block('f2'), 'drop', dt);
      assert.deepEqual(calls.folders, [], 'no folder reorder');
      assert.deepEqual(calls.envs, [['B', 'A']], 'the environment row under it takes the drop');
    } finally {
      view.unmount();
    }
  });

  it('FD-3: a folder dragged from another environment is refused', () => {
    const { view, calls, block } = renderSidebar();
    try {
      const dt = new h.FakeDataTransfer();
      // a drag that started in environment B (e.g. another window / list)
      dt.setData(FOLDER_DRAG_TYPE, JSON.stringify({ envId: 'B', folderId: 'g1' }));
      h.drag(block('f1'), 'drop', dt);
      assert.deepEqual(calls.folders, [], 'cross-environment drop ignored');
    } finally {
      view.unmount();
    }
  });

  const input = (view: { container: Element }) =>
    view.container.querySelector('input.folder-rename-input') as HTMLInputElement | null;
  function typeInto(el: HTMLInputElement, value: string) {
    h.act(() => {
      const setter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
    });
  }

  it('U6: double-click renames a folder inline; Enter saves, Escape cancels', () => {
    const { view, calls, row } = renderSidebar();
    const title = row('Two').querySelector('.folder-title')!;
    h.act(() => {
      title.dispatchEvent(new h.dom.window.MouseEvent('dblclick', { bubbles: true }));
    });
    const el = input(view);
    assert.ok(el, 'inline input open');
    assert.equal(el!.value, 'Two');
    typeInto(el!, 'Second');
    h.key(el!, { key: 'Enter' });
    assert.deepEqual(calls.renames, [['A', 'f2', 'Second']]);
    assert.equal(input(view), null);
    h.act(() => {
      row('One').querySelector('.folder-title')!.dispatchEvent(new h.dom.window.MouseEvent('dblclick', { bubbles: true }));
    });
    h.key(input(view)!, { key: 'Escape' });
    assert.equal(input(view), null);
    assert.equal(calls.renames.length, 1, 'Escape saves nothing');
    view.unmount();
  });

  it('U6: F2 on a focused folder row starts the rename; the folder menu has Rename', () => {
    const { view, row } = renderSidebar();
    h.key(row('Three'), { key: 'F2' });
    assert.equal(input(view)?.value, 'Three');
    h.key(input(view)!, { key: 'Escape' });
    h.click(view.container.querySelector('[aria-label="More actions for folder One"]')!);
    const items = [...h.dom.window.document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    assert.ok(items.includes('Rename'), items.join(','));
    view.unmount();
  });

  it('U3: view-only environments hide edit controls (add, delete, move, rename)', () => {
    const { view, row } = renderSidebar({ canEdit: (id: string) => id !== 'A' });
    const text = view.container.textContent ?? '';
    assert.doesNotMatch(text, /\+ Add/);
    assert.equal(view.container.querySelector('[aria-label="Move folder Two up"]'), null);
    assert.equal(view.container.querySelector('[title^="Delete folder"]'), null);
    assert.equal(view.container.querySelector('[aria-label="Delete environment Alpha"]'), null);
    assert.ok(view.container.querySelector('[aria-label="Delete environment Beta"]'), 'editable env keeps delete');
    h.key(row('Two'), { key: 'F2' });
    assert.equal(input(view), null, 'no rename');
    h.click(view.container.querySelector('[aria-label="More actions for folder One"]')!);
    const items = [...h.dom.window.document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    assert.ok(!items.includes('Rename') && !items.includes('Delete folder'), items.join(','));
    view.unmount();
  });

  it('U5: the linked folder is marked current', () => {
    const { view, row } = renderSidebar({ linkedFolderId: 'f3' });
    assert.equal(row('Three').getAttribute('aria-current'), 'true');
    assert.ok(view.container.querySelector('[data-folder-id="f3"]')!.classList.contains('is-linked'));
    assert.equal(row('One').getAttribute('aria-current'), null);
    view.unmount();
  });
});
