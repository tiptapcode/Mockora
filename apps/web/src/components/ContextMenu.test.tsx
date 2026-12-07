import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createDefaultEnvironment, type EnvironmentDefinition } from '@mockora/shared';
import { setupDom } from '../test/dom';

/** SH-4: right-click and ⋯ menus on environments and folders in the sidebar. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let EnvSidebar: typeof import('./EnvSidebar').EnvSidebar;

function envs(): EnvironmentDefinition[] {
  return [
    createDefaultEnvironment({ id: 'A', name: 'Alpha', folders: [{ id: 'f1', name: 'Orders', sortOrder: 0 }] }),
    createDefaultEnvironment({ id: 'B', name: 'Beta', folders: [] })
  ];
}

function render(extra: { linkedFolderId?: string | null } = {}) {
  const calls = {
    share: [] as unknown[],
    copy: [] as unknown[],
    deleteFolder: [] as string[],
    deleteEnv: [] as string[]
  };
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
      onDeleteFolder={(id) => calls.deleteFolder.push(id)}
      onReorderFolders={noop}
      onDeleteEnv={(id) => calls.deleteEnv.push(id)}
      onRenameEnv={noop}
      onReorderEnvs={noop}
      onDuplicateRoute={noop}
      onToggleRoute={noop}
      onDeleteRoute={noop}
      onCopyRoutePath={noop}
      onCopyRouteCurl={noop}
      onOpenSearchHit={noop}
      onShare={(t) => calls.share.push(t)}
      onCopyLink={(t) => calls.copy.push(t)}
      linkedFolderId={extra.linkedFolderId ?? null}
    />
  );
  return { view, calls };
}

function contextMenu(el: Element, at = { x: 40, y: 60 }) {
  const ev = new h.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y });
  h.act(() => {
    el.dispatchEvent(ev);
  });
  return ev;
}

const menu = () => h.dom.window.document.querySelector('[role="menu"].context-menu');
const items = () => [...(menu()?.querySelectorAll('[role="menuitem"]') ?? [])].map((b) => b.textContent);
const item = (id: string) => menu()?.querySelector(`[data-menu-item="${id}"]`) as HTMLElement;

describe('folder and environment menus (SH-4)', () => {
  before(async () => {
    h = await setupDom();
    ({ EnvSidebar } = await import('./EnvSidebar'));
  });
  after(() => h.close());

  it('right-click on a folder opens Share…, Copy link and Delete at the pointer', () => {
    const { view, calls } = render();
    const row = view.container.querySelector('[aria-label="Folder Orders"]')!;
    const ev = contextMenu(row);
    assert.equal(ev.defaultPrevented, true, 'the browser menu is replaced');
    assert.deepEqual(items(), ['Share…', 'Copy link', 'Delete folder']);
    assert.equal((menu() as HTMLElement).style.left, '40px');
    h.click(item('copy-link'));
    assert.deepEqual(calls.copy, [{ envId: 'A', folderId: 'f1' }]);
    assert.equal(menu(), null, 'choosing an item closes the menu');
    contextMenu(row);
    h.click(item('share'));
    assert.deepEqual(calls.share, [{ type: 'folder', envId: 'A', folderId: 'f1' }]);
    view.unmount();
  });

  it('the ⋯ button opens the same menu; the environment menu has Rename and Delete', () => {
    const { view, calls } = render();
    h.click(view.container.querySelector('[aria-label="More actions for environment Alpha"]')!);
    assert.deepEqual(items(), ['Share…', 'Copy link', 'Rename', 'Delete environment']);
    h.click(item('share'));
    assert.deepEqual(calls.share, [{ type: 'environment', envId: 'A' }]);
    h.click(view.container.querySelector('[aria-label="More actions for environment Alpha"]')!);
    h.click(item('rename'));
    assert.ok(view.container.querySelector('.env-rename-input'), 'rename starts inline');
    view.unmount();
  });

  it('Escape closes the menu and arrow keys move focus', () => {
    const { view } = render();
    h.click(view.container.querySelector('[aria-label="More actions for folder Orders"]')!);
    const doc = h.dom.window.document;
    assert.equal(doc.activeElement?.textContent, 'Share…');
    h.key(menu()!, { key: 'ArrowDown' });
    assert.equal(doc.activeElement?.textContent, 'Copy link');
    h.key(menu()!, { key: 'ArrowUp' });
    h.key(menu()!, { key: 'ArrowUp' });
    assert.equal(doc.activeElement?.textContent, 'Delete folder', 'wraps around');
    h.key(doc.body, { key: 'Escape' });
    assert.equal(menu(), null);
    view.unmount();
  });

  it('issue 4: the menu renders on <body>, so the sidebar cannot clip it', () => {
    const { view } = render();
    contextMenu(view.container.querySelector('[aria-label="Folder Orders"]')!);
    assert.equal(menu()!.parentElement, h.dom.window.document.body);
    assert.equal(view.container.contains(menu()), false);
    view.unmount();
  });

  it('issue 4: at a narrow width it flips left and up to stay fully on screen', () => {
    const win = h.dom.window;
    const size = { w: win.innerWidth, h: win.innerHeight };
    const proto = win.HTMLElement.prototype;
    const realRect = proto.getBoundingClientRect;
    Object.defineProperty(win, 'innerWidth', { value: 320, configurable: true });
    Object.defineProperty(win, 'innerHeight', { value: 480, configurable: true });
    proto.getBoundingClientRect = function (this: HTMLElement) {
      const r = { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
      if (this.classList.contains('context-menu')) Object.assign(r, { width: 220, height: 130, right: 220, bottom: 130 });
      return { ...r, x: r.left, y: r.top, toJSON: () => r } as DOMRect;
    };
    try {
      const { view } = render();
      contextMenu(view.container.querySelector('[aria-label="Folder Orders"]')!, { x: 300, y: 450 });
      const style = (menu() as HTMLElement).style;
      assert.equal(style.visibility, '', 'shown once placed');
      assert.equal(style.left, '80px', 'flipped to the left of the pointer: 300 - 220');
      assert.equal(style.top, '320px', 'flipped above the pointer: 450 - 130');
      view.unmount();
    } finally {
      proto.getBoundingClientRect = realRect;
      Object.defineProperty(win, 'innerWidth', { value: size.w, configurable: true });
      Object.defineProperty(win, 'innerHeight', { value: size.h, configurable: true });
    }
  });

  it('a linked folder is highlighted', () => {
    const { view } = render({ linkedFolderId: 'f1' });
    assert.ok(view.container.querySelector('[data-folder-id="f1"]')?.classList.contains('is-linked'));
    view.unmount();
  });
});
