import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setupDom } from '../test/dom';

/** Issue 5: the left panel resizes, collapses, remembers, and is keyboard accessible. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let mod: typeof import('./SidebarResizer');
let lib: typeof import('../lib/sidebar-layout');

function press(el: Element, key: string, mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {}) {
  const ev = new h.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
  h.act(() => {
    el.dispatchEvent(ev);
  });
  return ev;
}
function pointer(el: Element, type: string, clientX: number) {
  h.act(() => {
    el.dispatchEvent(new h.dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 }));
  });
}

describe('sidebar resize and collapse (issue 5)', () => {
  before(async () => {
    h = await setupDom();
    mod = await import('./SidebarResizer');
    lib = await import('../lib/sidebar-layout');
  });
  after(() => h.close());

  function mountHarness() {
    function Harness() {
      const s = mod.useSidebarLayout();
      return (
        <div className={s.collapsed ? 'sidebar-collapsed' : ''} data-width={s.width}>
          <input aria-label="name" />
          <mod.SidebarResizer width={s.width} collapsed={s.collapsed} onWidth={s.setWidth} onToggle={s.toggle} onReset={s.reset} />
        </div>
      );
    }
    const view = h.mount(<Harness />);
    const sep = () => view.container.querySelector('[role="separator"]') as HTMLElement | null;
    return { view, sep, root: view.container.firstElementChild as HTMLElement };
  }

  it('is a separator with aria-valuenow; arrows, Shift, Home, End and double-click change the width', () => {
    const { view, sep } = mountHarness();
    assert.equal(sep()!.getAttribute('aria-orientation'), 'vertical');
    assert.equal(sep()!.getAttribute('aria-valuenow'), '260');
    assert.equal(sep()!.getAttribute('aria-valuemin'), String(lib.SIDEBAR_MIN));
    press(sep()!, 'ArrowRight');
    assert.equal(sep()!.getAttribute('aria-valuenow'), '276');
    press(sep()!, 'ArrowLeft', { shiftKey: true });
    assert.equal(sep()!.getAttribute('aria-valuenow'), '228');
    press(sep()!, 'Home');
    assert.equal(sep()!.getAttribute('aria-valuenow'), String(lib.SIDEBAR_MIN));
    press(sep()!, 'End');
    assert.equal(sep()!.getAttribute('aria-valuenow'), String(lib.sidebarMax(h.dom.window.innerWidth)));
    h.act(() => {
      sep()!.dispatchEvent(new h.dom.window.MouseEvent('dblclick', { bubbles: true }));
    });
    assert.equal(sep()!.getAttribute('aria-valuenow'), '260', 'double-click resets');
    view.unmount();
  });

  it('dragging resizes within the min and max', () => {
    const { view, sep } = mountHarness();
    pointer(sep()!, 'pointerdown', 100);
    pointer(sep()!, 'pointermove', 180);
    assert.equal(sep()!.getAttribute('aria-valuenow'), '340');
    pointer(sep()!, 'pointermove', -500);
    assert.equal(sep()!.getAttribute('aria-valuenow'), String(lib.SIDEBAR_MIN));
    pointer(sep()!, 'pointerup', -500);
    pointer(sep()!, 'pointermove', 900);
    assert.equal(sep()!.getAttribute('aria-valuenow'), String(lib.SIDEBAR_MIN), 'no drag after release');
    view.unmount();
  });

  it('the toggle and Ctrl/Cmd+B collapse and expand; the shortcut is ignored while typing', () => {
    const { view, sep, root } = mountHarness();
    const toggle = view.container.querySelector('.sidebar-toggle') as HTMLElement;
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    h.click(toggle);
    assert.equal(sep(), null);
    assert.ok(root.classList.contains('sidebar-collapsed'));
    assert.equal(toggle.getAttribute('aria-label'), 'Show sidebar');
    const ev = press(h.dom.window.document.body, 'b', { ctrlKey: true });
    assert.equal(ev.defaultPrevented, true);
    assert.ok(!root.classList.contains('sidebar-collapsed'));
    press(h.dom.window.document.body, 'b', { metaKey: true });
    assert.ok(root.classList.contains('sidebar-collapsed'));
    press(view.container.querySelector('input')!, 'b', { ctrlKey: true });
    assert.ok(root.classList.contains('sidebar-collapsed'), 'typing Ctrl+B in a field does nothing');
    view.unmount();
  });

  it('width and collapsed state persist; bad stored values fall back safely', () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    lib.saveSidebarLayout({ width: 333, collapsed: true }, store);
    assert.deepEqual(lib.loadSidebarLayout(store), { width: 333, collapsed: true });
    data.set(lib.SIDEBAR_STORAGE_KEY, JSON.stringify({ width: 99999, collapsed: 'yes' }));
    assert.deepEqual(lib.loadSidebarLayout(store), { width: lib.SIDEBAR_MAX, collapsed: false });
    data.set(lib.SIDEBAR_STORAGE_KEY, '{not json');
    assert.deepEqual(lib.loadSidebarLayout(store), { width: lib.SIDEBAR_DEFAULT, collapsed: false });
    assert.equal(lib.clampSidebarWidth(500, 700), 350, 'never more than half the window');
    assert.equal(lib.sidebarMax(1600), 560, 'min(560px, 50vw): the 560px cap on a wide window');
    assert.equal(lib.sidebarMax(900), 450, 'min(560px, 50vw): half the window on a narrow one');
    data.set(lib.SIDEBAR_STORAGE_KEY, JSON.stringify({ width: 500, collapsed: false }));
    assert.deepEqual(lib.loadSidebarLayout(store, 900), { width: 450, collapsed: false }, 'a saved width is held to 50vw when restored');
  });
});
