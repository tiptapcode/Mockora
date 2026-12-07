import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { useState } from 'react';
import {
  createDefaultResponse,
  normalizeBodyFormat,
  type HeaderKV,
  type RouteResponse
} from '@mockora/shared';
import { setupDom } from '../test/dom';
import type { BodyEditorProps, ResponseBodyPatch } from './ResponseBodyEditor';

/**
 * BF-2..BF-4 at the component level: the real ResponseBodyEditor with a
 * textarea standing in for Monaco, driven with DOM clicks and keys.
 */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let ResponseBodyEditor: typeof import('./ResponseBodyEditor').ResponseBodyEditor;

const editorCalls: BodyEditorProps[] = [];
function FakeEditor(props: BodyEditorProps) {
  editorCalls.push(props);
  return (
    <textarea
      data-fake-editor
      data-language={props.language}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
    />
  );
}

function render(initial: Partial<RouteResponse>) {
  const patches: ResponseBodyPatch[] = [];
  function Host() {
    const [r, setR] = useState(() => {
      const made = createDefaultResponse(initial);
      // legacy data: the field is absent, not just undefined
      if ('bodyFormat' in initial && initial.bodyFormat === undefined) delete made.bodyFormat;
      return made;
    });
    return (
      <ResponseBodyEditor
        body={r.body}
        bodyFormat={normalizeBodyFormat(r.bodyFormat, r.headers)}
        headers={r.headers}
        onChange={(p) => {
          patches.push(p);
          setR((prev) => ({ ...prev, ...p }));
        }}
        Editor={FakeEditor}
        headersEditor={<textarea data-headers-editor readOnly value={r.headers.map((x) => `${x.key}: ${x.value}`).join('\n')} />}
      />
    );
  }
  const view = h.mount(<Host />);
  const q = <T extends Element = HTMLElement>(sel: string) => view.container.querySelector(sel) as T | null;
  const trigger = () => q<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  const items = () => [...view.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  const button = (text: string) =>
    [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(text));
  return { view, patches, q, trigger, items, button };
}

const ct = (value: string): HeaderKV[] => [{ key: 'Content-Type', value }];

describe('ResponseBodyEditor (BF-2..BF-4)', () => {
  before(async () => {
    h = await setupDom();
    ({ ResponseBodyEditor } = await import('./ResponseBodyEditor'));
  });
  after(() => h.close());
  beforeEach(() => {
    editorCalls.length = 0;
  });

  it('infers the format from Content-Type for a response without bodyFormat', () => {
    const r = render({ headers: ct('text/xml'), body: '<a/>', bodyFormat: undefined });
    assert.equal(r.trigger().getAttribute('aria-label'), 'Body format: XML');
    assert.equal(r.q('[data-fake-editor]')!.getAttribute('data-language'), 'xml');
    r.view.unmount();
    const raw = render({ headers: [], body: 'x', bodyFormat: undefined });
    assert.equal(raw.trigger().getAttribute('aria-label'), 'Body format: Raw');
    assert.equal(raw.q('[data-fake-editor]')!.getAttribute('data-language'), 'plaintext');
    raw.view.unmount();
  });

  it('lists JSON, XML, HTML, YAML, JavaScript, a divider, then Raw, with the current one checked', () => {
    const r = render({ headers: ct('application/json') });
    assert.equal(r.trigger().getAttribute('aria-expanded'), 'false');
    h.click(r.trigger());
    assert.equal(r.trigger().getAttribute('aria-expanded'), 'true');
    const menu = r.q('[role="menu"]')!;
    assert.equal(menu.getAttribute('aria-label'), 'Body format');
    assert.deepEqual(
      r.items().map((b) => b.querySelector('.body-format-item-label')!.textContent),
      ['JSON', 'XML', 'HTML', 'YAML', 'JavaScript', 'Raw']
    );
    assert.deepEqual(r.items().map((b) => b.getAttribute('aria-checked')), ['true', 'false', 'false', 'false', 'false', 'false']);
    // the divider sits right before Raw
    const sep = menu.querySelector('[role="separator"]')!;
    assert.equal(sep.nextElementSibling?.getAttribute('data-format'), 'raw');
    // focus lands on the checked item
    assert.equal(h.dom.window.document.activeElement, r.items()[0]);
    r.view.unmount();
  });

  it('keyboard: arrows move, Home/End jump, Escape closes and returns focus', () => {
    const r = render({ headers: ct('application/json') });
    h.key(r.trigger(), { key: 'ArrowDown' });
    const doc = h.dom.window.document;
    assert.equal(doc.activeElement, r.items()[0]);
    h.key(r.items()[0]!, { key: 'ArrowDown' });
    assert.equal(doc.activeElement, r.items()[1]);
    h.key(r.items()[1]!, { key: 'ArrowUp' });
    h.key(r.items()[0]!, { key: 'ArrowUp' });
    assert.equal(doc.activeElement, r.items()[5], 'wraps to Raw');
    h.key(r.items()[5]!, { key: 'Home' });
    assert.equal(doc.activeElement, r.items()[0]);
    h.key(r.items()[0]!, { key: 'End' });
    assert.equal(doc.activeElement, r.items()[5]);
    h.key(r.items()[5]!, { key: 'Escape' });
    assert.equal(r.q('[role="menu"]'), null);
    assert.equal(doc.activeElement, r.trigger());
    r.view.unmount();
  });

  it('picking a format persists it and switches highlighting; the body is not touched', () => {
    const r = render({ headers: ct('application/json'), body: '{"a":1}' });
    h.click(r.trigger());
    h.click(r.items()[3]!); // YAML
    assert.deepEqual(r.patches[0], { bodyFormat: 'yaml' });
    assert.equal(r.trigger().getAttribute('aria-label'), 'Body format: YAML');
    assert.equal(r.q('[data-fake-editor]')!.getAttribute('data-language'), 'yaml');
    assert.equal((r.q('[data-fake-editor]') as HTMLTextAreaElement).value, '{"a":1}');
    r.view.unmount();
  });

  it('Content-Type offer: mismatched header is only changed when the user accepts', () => {
    const r = render({ headers: [{ key: 'X-Trace', value: '1' }, { key: 'content-type', value: 'application/json' }] });
    h.click(r.trigger());
    h.click(r.items()[1]!); // XML
    const offer = r.q('.body-ct-offer')!;
    assert.ok(offer, 'offer shown');
    assert.match(offer.textContent!, /application\/json/);
    assert.match(offer.textContent!, /application\/xml/);
    // nothing changed yet: only the format was patched
    assert.deepEqual(r.patches, [{ bodyFormat: 'xml' }]);
    h.click(r.button('Change header')!);
    assert.deepEqual(r.patches[1], {
      headers: [
        { key: 'X-Trace', value: '1' },
        { key: 'content-type', value: 'application/xml' }
      ]
    });
    assert.equal(r.q('.body-ct-offer'), null);
    r.view.unmount();
  });

  it('Content-Type offer: Keep current leaves the header; unset offers Add; a fitting header offers nothing', () => {
    const r = render({ headers: ct('application/json') });
    h.click(r.trigger());
    h.click(r.items()[2]!); // HTML
    h.click(r.button('Keep current')!);
    assert.equal(r.q('.body-ct-offer'), null);
    assert.ok(r.patches.every((p) => !('headers' in p)));
    r.view.unmount();

    const unset = render({ headers: [] });
    h.click(unset.trigger());
    h.click(unset.items()[4]!); // JavaScript
    assert.match(unset.q('.body-ct-offer')!.textContent!, /No Content-Type header/);
    h.click(unset.button('Add header')!);
    assert.deepEqual(unset.patches.at(-1), { headers: [{ key: 'Content-Type', value: 'application/javascript' }] });
    unset.view.unmount();

    const fits = render({ headers: ct('application/xml; charset=utf-8'), bodyFormat: 'json' });
    h.click(fits.trigger());
    h.click(fits.items()[1]!); // XML
    assert.equal(fits.q('.body-ct-offer'), null);
    fits.view.unmount();
  });

  it('shows a JSON error inline without blocking edits, and Beautify fixes the layout', () => {
    const r = render({ headers: ct('application/json'), body: '{"a":' });
    const issue = r.q('[data-body-issue]')!;
    assert.ok(issue);
    assert.match(issue.textContent!, /You can still save/);
    assert.equal(issue.getAttribute('role'), 'status');
    // Beautify on invalid JSON keeps the body and says why
    h.click(r.button('Beautify')!);
    assert.equal(r.patches.length, 0);
    assert.match(r.q('[data-body-issue]')!.textContent!, /Fix it to beautify/);
    r.view.unmount();

    const ok = render({ headers: ct('application/json'), body: '{"a":[1,2]}' });
    assert.equal(ok.q('[data-body-issue]'), null);
    h.click(ok.button('Beautify')!);
    assert.deepEqual(ok.patches[0], { body: '{\n  "a": [\n    1,\n    2\n  ]\n}' });
    ok.view.unmount();
  });

  it('HTML preview renders in a sandboxed iframe with no scripts and no same-origin', () => {
    const html = '<p>Hi</p><script>parent.document.title="x"</script>';
    const r = render({ headers: ct('text/html'), body: html });
    const toggle = r.button('Preview')!;
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    h.click(toggle);
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    const frame = r.q<HTMLIFrameElement>('iframe')!;
    assert.ok(frame);
    assert.equal(frame.getAttribute('sandbox'), '', 'empty sandbox: every capability off');
    assert.ok(!/allow-scripts|allow-same-origin/.test(frame.getAttribute('sandbox')!));
    assert.equal(frame.getAttribute('srcdoc'), html);
    assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
    assert.equal(frame.getAttribute('title'), 'HTML preview');
    assert.equal(r.q('[data-fake-editor]'), null, 'editor hidden while previewing');
    h.click(toggle);
    assert.ok(r.q('[data-fake-editor]'));
    r.view.unmount();
  });

  it('JSON, XML and YAML previews are pretty-printed and read-only; JavaScript and Raw have none', () => {
    const r = render({ headers: ct('application/xml'), body: '<a><b>1</b></a>' });
    h.click(r.button('Preview')!);
    const pre = r.q('pre[data-preview-format="xml"]')!;
    assert.equal(pre.textContent, '<a>\n  <b>1</b>\n</a>');
    assert.match(pre.getAttribute('aria-label')!, /read-only/);
    assert.equal(r.q('textarea'), null);
    r.view.unmount();

    const yaml = render({ headers: ct('application/yaml'), body: 'a:    1' });
    h.click(yaml.button('Preview')!);
    assert.equal(yaml.q('pre[data-preview-format="yaml"]')!.textContent, 'a: 1\n');
    yaml.view.unmount();

    const js = render({ headers: ct('application/javascript'), body: 'x()' });
    assert.equal(js.button('Preview')!.disabled, true);
    assert.equal(js.button('Beautify')!.disabled, true);
    js.view.unmount();
  });

  it('Body / Headers tabs: count shown, arrow keys switch, headers editor under its tab', () => {
    const r = render({ headers: [...ct('application/json'), { key: 'X-A', value: '1' }] });
    const tabs = [...r.view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    assert.equal(tabs.length, 2);
    assert.equal(tabs[1]!.textContent, 'Headers 2');
    assert.equal(tabs[0]!.getAttribute('aria-selected'), 'true');
    assert.equal(tabs[1]!.tabIndex, -1);
    h.key(tabs[0]!, { key: 'ArrowRight' });
    assert.equal(tabs[1]!.getAttribute('aria-selected'), 'true');
    assert.equal(h.dom.window.document.activeElement, tabs[1]);
    assert.ok(r.q('[data-headers-editor]'));
    assert.equal(r.q('[data-fake-editor]'), null);
    const panel = r.q('[role="tabpanel"]')!;
    assert.equal(panel.getAttribute('aria-labelledby'), tabs[1]!.id);
    h.key(tabs[1]!, { key: 'Home' });
    assert.ok(r.q('[data-fake-editor]'));
    r.view.unmount();
  });
});
