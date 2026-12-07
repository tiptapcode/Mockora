import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setupDom } from '../test/dom';

/** TT-1: the info tooltip opens on hover and keyboard focus, closes on Escape. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let InfoTip: typeof import('./ui/InfoTip').InfoTip;
let FieldLabel: typeof import('./ui/InfoTip').FieldLabel;

describe('InfoTip (TT-1)', () => {
  before(async () => {
    h = await setupDom();
    ({ InfoTip, FieldLabel } = await import('./ui/InfoTip'));
  });
  after(() => h.close());

  it('describes its button with the tip text, and opens on focus, closes on Escape and blur', () => {
    const view = h.mount(<InfoTip label="traffic modes">Matched routes always win.</InfoTip>);
    const btn = view.container.querySelector('button')!;
    const tip = view.container.querySelector('[role="tooltip"]')!;
    assert.equal(btn.getAttribute('aria-label'), 'About traffic modes');
    assert.equal(btn.getAttribute('aria-describedby'), tip.id);
    assert.equal(tip.textContent, 'Matched routes always win.');
    const wrap = view.container.querySelector('.info-tip')!;
    assert.equal(wrap.classList.contains('is-open'), false);
    h.act(() => btn.focus());
    assert.equal(wrap.classList.contains('is-open'), true);
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    h.key(btn, { key: 'Escape' });
    assert.equal(wrap.classList.contains('is-open'), false);
    h.act(() => btn.focus());
    h.act(() => btn.blur());
    assert.equal(wrap.classList.contains('is-open'), false);
    view.unmount();
  });

  it('opens on hover and closes when the pointer leaves', () => {
    const view = h.mount(<InfoTip label="x">Tip</InfoTip>);
    const wrap = view.container.querySelector('.info-tip')!;
    // React maps mouseenter/leave from mouseover/mouseout at the root
    h.act(() => {
      wrap.dispatchEvent(new h.dom.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: h.dom.window.document.body }));
    });
    assert.equal(wrap.classList.contains('is-open'), true);
    h.act(() => {
      wrap.dispatchEvent(new h.dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: h.dom.window.document.body }));
    });
    assert.equal(wrap.classList.contains('is-open'), false);
    view.unmount();
  });

  it('U9: a click pins it open past blur and mouse leave; click again, Escape or a click outside closes it', () => {
    const view = h.mount(<div><InfoTip label="pin">Tip</InfoTip><p id="outside">x</p></div>);
    const btn = view.container.querySelector('button')!;
    const wrap = view.container.querySelector('.info-tip')!;
    const isOpen = () => wrap.classList.contains('is-open');
    h.act(() => btn.focus());
    h.click(btn);
    assert.equal(btn.getAttribute('aria-pressed'), 'true');
    h.act(() => btn.blur());
    h.act(() => {
      wrap.dispatchEvent(new h.dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: h.dom.window.document.body }));
    });
    assert.equal(isOpen(), true, 'pinned survives blur and mouse leave');
    h.click(btn);
    h.act(() => btn.blur());
    assert.equal(isOpen(), false, 'second click unpins');
    h.click(btn);
    assert.equal(isOpen(), true);
    h.key(btn, { key: 'Escape' });
    assert.equal(isOpen(), false, 'Escape closes a pinned tip');
    h.click(btn);
    h.act(() => btn.blur());
    const outside = view.container.querySelector('#outside')!;
    h.act(() => {
      outside.dispatchEvent(new h.dom.window.MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(isOpen(), false, 'a click outside closes it');
    view.unmount();
  });

  /**
   * A key press the way a browser delivers it to a focused <button>: keydown, then
   * (unless prevented) the click it turns Enter into, and for Space the click after keyup.
   */
  function press(btn: HTMLButtonElement, key: 'Enter' | ' ' | 'Escape') {
    const W = h.dom.window;
    const down = new W.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    h.act(() => void btn.dispatchEvent(down));
    if (key === 'Enter' && !down.defaultPrevented) h.act(() => btn.click());
    const up = new W.KeyboardEvent('keyup', { key, bubbles: true, cancelable: true });
    h.act(() => void btn.dispatchEvent(up));
    if (key === ' ' && !down.defaultPrevented && !up.defaultPrevented) h.act(() => btn.click());
  }

  it('U9: Enter and Space pin it, and never close it once pinned; Escape still does', () => {
    const view = h.mount(<InfoTip label="keys">Tip</InfoTip>);
    const btn = view.container.querySelector('button')!;
    const wrap = view.container.querySelector('.info-tip')!;
    h.act(() => btn.focus());
    press(btn, 'Enter');
    assert.equal(btn.getAttribute('aria-pressed'), 'true');
    press(btn, 'Enter');
    assert.equal(btn.getAttribute('aria-pressed'), 'true', 'a second Enter leaves it pinned');
    assert.equal(wrap.classList.contains('is-open'), true);
    press(btn, 'Escape');
    assert.equal(wrap.classList.contains('is-open'), false, 'Escape closes it');
    press(btn, ' ');
    assert.equal(btn.getAttribute('aria-pressed'), 'true');
    press(btn, ' ');
    assert.equal(btn.getAttribute('aria-pressed'), 'true', 'a second Space leaves it pinned');
    assert.equal(wrap.classList.contains('is-open'), true);
    view.unmount();
  });

  it('click to pin, mouse leaves, Enter on the focused trigger: it stays open (the body editor path)', () => {
    const view = h.mount(<InfoTip label="mouse then keys">Tip</InfoTip>);
    const btn = view.container.querySelector('button')!;
    const wrap = view.container.querySelector('.info-tip')!;
    const isOpen = () => wrap.classList.contains('is-open');
    h.act(() => {
      wrap.dispatchEvent(new h.dom.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: h.dom.window.document.body }));
    });
    h.act(() => btn.focus()); // a mouse press focuses the button
    h.click(btn);
    assert.equal(btn.getAttribute('aria-pressed'), 'true');
    h.act(() => {
      wrap.dispatchEvent(new h.dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: h.dom.window.document.body }));
    });
    assert.equal(isOpen(), true, 'still open after the mouse leaves');
    assert.equal(h.dom.window.document.activeElement, btn, 'the trigger keeps focus');
    press(btn, 'Enter');
    assert.equal(isOpen(), true, 'Enter does not close it');
    assert.equal(btn.getAttribute('aria-pressed'), 'true');
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    press(btn, 'Escape');
    assert.equal(isOpen(), false, 'Escape closes it');
    // the mouse still toggles
    h.click(btn);
    assert.equal(isOpen(), true);
    h.click(btn);
    assert.equal(isOpen(), false, 'a second click unpins');
    view.unmount();
  });

  it('FieldLabel keeps the tip button outside the <label>', () => {
    const view = h.mount(<FieldLabel tip="Help text">Mode</FieldLabel>);
    const label = view.container.querySelector('label')!;
    assert.equal(label.textContent, 'Mode');
    assert.equal(label.querySelector('button'), null);
    assert.ok(view.container.querySelector('.field-label-row button[aria-label="About Mode"]'));
    view.unmount();
    const plain = h.mount(<FieldLabel>Name</FieldLabel>);
    assert.equal(plain.container.querySelector('button'), null);
    plain.unmount();
  });
});
