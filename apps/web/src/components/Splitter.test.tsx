import { useState } from 'react';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setupDom } from '../test/dom';

/** The shared splitter: drag, keys, double-click and ARIA, in both orientations. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let mod: typeof import('./Splitter');
let layout: typeof import('../lib/panel-layout');
let hooks: typeof import('./usePanelLayout');

function press(el: Element, key: string, mods: { shiftKey?: boolean } = {}) {
  const ev = new h.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
  h.act(() => {
    el.dispatchEvent(ev);
  });
  return ev;
}
function pointer(el: Element, type: string, at: { x?: number; y?: number }) {
  h.act(() => {
    el.dispatchEvent(new h.dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: at.x ?? 0, clientY: at.y ?? 0, button: 0 }));
  });
}

before(async () => {
  h = await setupDom();
  mod = await import('./Splitter');
  layout = await import('../lib/panel-layout');
  hooks = await import('./usePanelLayout');
});
after(() => h.close());

describe('Splitter', () => {
  function mountSplitter(props: { orientation: 'vertical' | 'horizontal'; invert?: boolean; start: number; min: number; max: number }) {
    const calls = { resets: 0 };
    function Host() {
      const [v, setV] = useState(props.start);
      return (
        <mod.Splitter
          orientation={props.orientation}
          invert={props.invert}
          label="Resize"
          value={v}
          min={props.min}
          max={props.max}
          onChange={(n) => setV(Math.min(props.max, Math.max(props.min, n)))}
          onReset={() => {
            calls.resets++;
            setV(props.start);
          }}
        />
      );
    }
    const view = h.mount(<Host />);
    const sep = () => view.container.querySelector('[role="separator"]') as HTMLElement;
    return { view, sep, calls };
  }

  it('horizontal: ArrowUp / ArrowDown move the boundary, Shift steps further, Home / End hit the limits, double-click resets', () => {
    const { view, sep, calls } = mountSplitter({ orientation: 'horizontal', start: 200, min: 72, max: 500 });
    assert.equal(sep().getAttribute('role'), 'separator');
    assert.equal(sep().getAttribute('aria-orientation'), 'horizontal');
    assert.equal(sep().getAttribute('aria-valuenow'), '200');
    assert.equal(sep().getAttribute('aria-valuemin'), '72');
    assert.equal(sep().getAttribute('aria-valuemax'), '500');
    assert.equal(sep().getAttribute('tabindex'), '0');
    press(sep(), 'ArrowDown');
    assert.equal(sep().getAttribute('aria-valuenow'), '216');
    press(sep(), 'ArrowUp', { shiftKey: true });
    assert.equal(sep().getAttribute('aria-valuenow'), '168');
    assert.equal(press(sep(), 'ArrowLeft').defaultPrevented, false, 'horizontal ignores the sideways arrows');
    assert.equal(sep().getAttribute('aria-valuenow'), '168');
    press(sep(), 'Home');
    assert.equal(sep().getAttribute('aria-valuenow'), '72');
    press(sep(), 'End');
    assert.equal(sep().getAttribute('aria-valuenow'), '500');
    h.act(() => {
      sep().dispatchEvent(new h.dom.window.MouseEvent('dblclick', { bubbles: true }));
    });
    assert.equal(calls.resets, 1);
    assert.equal(sep().getAttribute('aria-valuenow'), '200');
    view.unmount();
  });

  it('horizontal: dragging down grows the panel above, and the value stays within the limits', () => {
    const { view, sep } = mountSplitter({ orientation: 'horizontal', start: 200, min: 72, max: 500 });
    pointer(sep(), 'pointerdown', { y: 300 });
    assert.ok(h.dom.window.document.body.classList.contains(mod.RESIZING_ROW));
    pointer(sep(), 'pointermove', { y: 340 });
    assert.equal(sep().getAttribute('aria-valuenow'), '240');
    pointer(sep(), 'pointermove', { y: 9000 });
    assert.equal(sep().getAttribute('aria-valuenow'), '500');
    pointer(sep(), 'pointermove', { y: -9000 });
    assert.equal(sep().getAttribute('aria-valuenow'), '72');
    pointer(sep(), 'pointerup', { y: -9000 });
    assert.ok(!h.dom.window.document.body.classList.contains(mod.RESIZING_ROW));
    pointer(sep(), 'pointermove', { y: 400 });
    assert.equal(sep().getAttribute('aria-valuenow'), '72', 'no drag after release');
    view.unmount();
  });

  it('vertical + invert (a right-hand panel): dragging left or pressing ArrowLeft makes it wider', () => {
    const { view, sep } = mountSplitter({ orientation: 'vertical', invert: true, start: 380, min: 280, max: 700 });
    assert.equal(sep().getAttribute('aria-orientation'), 'vertical');
    pointer(sep(), 'pointerdown', { x: 1000 });
    assert.ok(h.dom.window.document.body.classList.contains(mod.RESIZING_COL));
    pointer(sep(), 'pointermove', { x: 940 });
    assert.equal(sep().getAttribute('aria-valuenow'), '440');
    pointer(sep(), 'pointermove', { x: 1100 });
    assert.equal(sep().getAttribute('aria-valuenow'), '280');
    pointer(sep(), 'pointerup', { x: 1100 });
    press(sep(), 'ArrowLeft');
    assert.equal(sep().getAttribute('aria-valuenow'), '296');
    press(sep(), 'ArrowRight', { shiftKey: true });
    assert.equal(sep().getAttribute('aria-valuenow'), '280');
    view.unmount();
  });
});

describe('panel size hooks', () => {
  function Probe(props: { left: number; out: { right?: ReturnType<typeof hooks.useRightPanelWidth>; logs?: ReturnType<typeof hooks.useLogsSplit> } }) {
    props.out.right = hooks.useRightPanelWidth(props.left);
    props.out.logs = hooks.useLogsSplit();
    return null;
  }
  before(() => {
    Object.defineProperty(h.dom.window, 'innerWidth', { value: 1600, configurable: true, writable: true });
  });
  const withStorage = () => {
    const data = new Map<string, string>();
    const fake = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    Object.defineProperty(globalThis, 'localStorage', { value: fake, configurable: true, writable: true });
    return data;
  };

  it('persist the right panel width and the logs split across a remount, and reset clears them', () => {
    const data = withStorage();
    const out: Parameters<typeof Probe>[0]['out'] = {};
    let view = h.mount(<Probe left={260} out={out} />);
    assert.equal(out.right!.width, layout.RIGHT_PANEL_DEFAULT);
    assert.equal(out.logs!.height, null);
    h.act(() => out.right!.setWidth(450));
    h.act(() => out.logs!.setHeight(222));
    assert.equal(data.get(layout.RIGHT_PANEL_STORAGE_KEY), JSON.stringify({ width: 450 }));
    assert.equal(data.get(layout.LOGS_SPLIT_STORAGE_KEY), JSON.stringify({ height: 222 }));
    view.unmount();

    view = h.mount(<Probe left={260} out={out} />);
    assert.equal(out.right!.width, 450, 'restored');
    assert.equal(out.logs!.height, 222, 'restored');
    h.act(() => out.right!.reset());
    h.act(() => out.logs!.reset());
    assert.equal(out.right!.width, layout.RIGHT_PANEL_DEFAULT);
    assert.equal(out.logs!.height, null);
    view.unmount();
  });

  it('hold the right panel to what fits next to the left panel, without losing the saved choice', () => {
    const data = withStorage();
    data.set(layout.RIGHT_PANEL_STORAGE_KEY, JSON.stringify({ width: 700 }));
    const out: Parameters<typeof Probe>[0]['out'] = {};
    const vw = h.dom.window.innerWidth;
    const view = h.mount(<Probe left={0} out={out} />);
    assert.equal(out.right!.width, layout.clampRightPanelWidth(700, vw, 0));
    view.rerender(<Probe left={560} out={out} />);
    assert.equal(out.right!.width, layout.clampRightPanelWidth(700, vw, 560), 'a wider left panel takes room from the right one');
    assert.equal(out.right!.max, layout.rightPanelMax(vw, 560));
    view.rerender(<Probe left={0} out={out} />);
    assert.equal(out.right!.width, layout.clampRightPanelWidth(700, vw, 0), 'and gives it back when collapsed');
    view.unmount();
  });
});
