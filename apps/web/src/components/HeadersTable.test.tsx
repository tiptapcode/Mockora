import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { useState } from 'react';
import type { HeaderKV } from '@mockora/shared';
import { setupDom } from '../test/dom';
import { suggestHeaderNames } from '../lib/header-names';

/** HT-2: the headers table, driven with real DOM input, click and key events. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let HeadersTable: typeof import('./HeadersTable').HeadersTable;
let countHeaders: typeof import('./HeadersTable').countHeaders;

function render(initial: HeaderKV[]) {
  const saved: HeaderKV[][] = [];
  function Host() {
    const [headers, setHeaders] = useState(initial);
    return (
      <HeadersTable
        label="Response headers"
        headers={headers}
        onChange={(next) => {
          saved.push(next);
          setHeaders(next);
        }}
      />
    );
  }
  const view = h.mount(<Host />);
  const rows = () => [...view.container.querySelectorAll('tbody tr')];
  const input = (row: number, field: string) =>
    view.container.querySelector<HTMLInputElement>(`input[data-row="${row}"][data-field="${field}"]`)!;
  return { view, saved, rows, input, last: () => saved[saved.length - 1] };
}

/** Set a controlled input's value the way a user typing does. */
function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')!.set!;
  h.act(() => {
    setter.call(el, value);
    el.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
  });
}

describe('HeadersTable (HT-2)', () => {
  before(async () => {
    h = await setupDom();
    ({ HeadersTable, countHeaders } = await import('./HeadersTable'));
  });
  after(() => h.close());

  it('renders checkbox, key, value, description and delete per row, plus one empty row', () => {
    const r = render([
      { key: 'Content-Type', value: 'application/json' },
      { key: 'X-Off', value: '1', enabled: false, description: 'later' }
    ]);
    const heads = [...r.view.container.querySelectorAll('thead th')].map((t) => t.textContent);
    assert.deepEqual(heads, ['Send', 'Key', 'Value', 'Description', 'Actions']);
    assert.equal(r.rows().length, 3, 'two headers + the empty row');
    assert.equal(r.input(1, 'description').value, 'later');
    const boxes = r.view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    assert.equal(boxes.length, 2, 'the empty row has no checkbox');
    assert.deepEqual([...boxes].map((b) => b.checked), [true, false]);
    assert.equal(r.view.container.querySelectorAll('.headers-delete').length, 2);
    assert.ok(r.rows()[1]!.classList.contains('is-disabled'));
    r.view.unmount();
  });

  it('typing in the empty row adds a header and a new empty row appears', () => {
    const r = render([]);
    assert.equal(r.rows().length, 1);
    type(r.input(0, 'key'), 'X-Trace');
    assert.deepEqual(r.last(), [{ key: 'X-Trace', value: '' }]);
    assert.equal(r.rows().length, 2);
    type(r.input(0, 'value'), 'abc');
    type(r.input(0, 'description'), 'for tracing');
    assert.deepEqual(r.last(), [{ key: 'X-Trace', value: 'abc', description: 'for tracing' }]);
    // typing a value first in the empty row also adds a row
    type(r.input(1, 'value'), 'v');
    assert.deepEqual(r.last()![1], { key: '', value: 'v' });
    r.view.unmount();
  });

  it('unchecking keeps the row (saved, not sent); rechecking drops the flag; delete removes it', () => {
    const r = render([
      { key: 'A', value: '1' },
      { key: 'B', value: '2' }
    ]);
    const box = r.view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0]!;
    h.click(box);
    assert.deepEqual(r.last(), [{ key: 'A', value: '1', enabled: false }, { key: 'B', value: '2' }]);
    h.click(r.view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0]!);
    assert.deepEqual(r.last(), [{ key: 'A', value: '1' }, { key: 'B', value: '2' }]);
    h.click(r.view.container.querySelector<HTMLButtonElement>('button[aria-label="Delete A"]')!);
    assert.deepEqual(r.last(), [{ key: 'B', value: '2' }]);
    assert.equal(r.rows().length, 2);
    r.view.unmount();
  });

  it('the key cell suggests standard header names; arrows and Enter pick one, Escape closes', () => {
    const r = render([]);
    const key = r.input(0, 'key');
    assert.equal(key.getAttribute('role'), 'combobox');
    h.act(() => key.focus());
    type(key, 'acc');
    const options = () => [...r.view.container.querySelectorAll('[role="option"]')].map((o) => o.textContent);
    assert.deepEqual(options().slice(0, 4), ['Accept', 'Accept-Charset', 'Accept-Encoding', 'Accept-Language']);
    assert.equal(key.getAttribute('aria-expanded'), 'true');
    h.key(key, { key: 'ArrowDown' });
    assert.equal(r.view.container.querySelector('[aria-selected="true"]')!.textContent, 'Accept-Charset');
    assert.equal(key.getAttribute('aria-activedescendant'), r.view.container.querySelector('[aria-selected="true"]')!.id);
    h.key(key, { key: 'Enter' });
    assert.deepEqual(r.last(), [{ key: 'Accept-Charset', value: '' }]);
    assert.equal(r.view.container.querySelector('[role="listbox"]'), null);
    type(r.input(0, 'key'), 'Content-T');
    assert.ok(options().includes('Content-Type'));
    h.key(r.input(0, 'key'), { key: 'Escape' });
    assert.equal(r.view.container.querySelector('[role="listbox"]'), null);
    r.view.unmount();
  });

  it('clicking a suggestion fills the key', () => {
    const r = render([]);
    const key = r.input(0, 'key');
    h.act(() => key.focus());
    type(key, 'auth');
    const opt = [...r.view.container.querySelectorAll('[role="option"]')].find((o) => o.textContent === 'Authorization')!;
    h.act(() => {
      opt.dispatchEvent(new h.dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(r.last(), [{ key: 'Authorization', value: '' }]);
    r.view.unmount();
  });

  it('counts only enabled rows with a key (the tab number)', () => {
    assert.equal(
      countHeaders([
        { key: 'A', value: '1' },
        { key: 'B', value: '2', enabled: false },
        { key: ' ', value: 'x' },
        { key: 'C', value: '' }
      ]),
      2
    );
  });

  it('suggestions put prefix matches first and skip an exact match', () => {
    assert.deepEqual(suggestHeaderNames('cont', 3), ['Content-Disposition', 'Content-Encoding', 'Content-Language']);
    assert.ok(suggestHeaderNames('origin').includes('Access-Control-Allow-Origin'));
    assert.ok(!suggestHeaderNames('content-type').includes('Content-Type'));
  });
});

describe('M4: invalid header rows are flagged inline', () => {
  before(async () => {
    h = await setupDom();
    ({ HeadersTable, countHeaders } = await import('./HeadersTable'));
  });
  after(() => h.close());

  it('a key with a space or a value with a non-Latin-1 character shows a message on that row', () => {
    const r = render([{ key: 'X-Ok', value: '1' }]);
    type(r.input(0, 'key'), 'Bad Key');
    const alert = r.view.container.querySelector('[role="alert"]');
    assert.ok(alert, 'message shown');
    assert.match(alert!.textContent ?? '', /not a valid header name/);
    assert.equal(r.input(0, 'key').getAttribute('aria-invalid'), 'true');
    type(r.input(0, 'key'), 'X-Mark');
    type(r.input(0, 'value'), 'ok \u2713 done');
    assert.match(r.view.container.querySelector('[role="alert"]')?.textContent ?? '', /Latin-1/);
    type(r.input(0, 'value'), 'fine');
    assert.equal(r.view.container.querySelector('[role="alert"]'), null);
  });
});
