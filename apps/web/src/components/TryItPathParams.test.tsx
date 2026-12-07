import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { setupDom } from '../test/dom';

/** Try it never sends a literal {x}: it fills path params or waits for them. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let Panel: typeof import('./TryItPanel').TryItPanel;
let Toasts: typeof import('./feedback/Toast').ToastProvider;
let Theme: typeof import('./ThemeProvider').ThemeProvider;
const realFetch = globalThis.fetch;
const calls: string[] = [];

describe('Try it path parameters', () => {
  before(async () => {
    h = await setupDom();
    ({ TryItPanel: Panel } = await import('./TryItPanel'));
    ({ ToastProvider: Toasts } = await import('./feedback/Toast'));
    ({ ThemeProvider: Theme } = await import('./ThemeProvider'));
    // jsdom has neither; the theme provider and the editor shell ask for them
    const w = h.dom.window as unknown as Record<string, unknown>;
    w.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    const g = globalThis as Record<string, unknown>;
    g.requestAnimationFrame = (fn: () => void) => setTimeout(fn, 0);
    g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
    globalThis.fetch = (async (url: unknown) => {
      calls.push(String(url));
      return new Response('{"ok":true}', { status: 200, statusText: 'OK' });
    }) as typeof fetch;
  });
  afterEach(() => {
    calls.length = 0;
  });
  after(() => {
    globalThis.fetch = realFetch;
    h.close();
  });

  const mount = (path: string, requestSample?: { contentType: string; body: string }) =>
    h.mount(
      <Theme>
      <Toasts>
        <Panel
          baseUrl="http://127.0.0.1:4000"
          method="POST"
          path={path}
          routeId="r1"
          running
          requestSample={requestSample}
        />
      </Toasts>
      </Theme>
    );
  const sendButton = (c: Element) => [...c.querySelectorAll('button')].find((b) => /^Send/.test(b.textContent ?? ''))!;
  /** React tracks the value setter, so go through the native one and fire a real input event. */
  function type(el: HTMLInputElement, value: string) {
    const set = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')!.set!;
    h.act(() => {
      set.call(el, value);
      el.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
    });
  }
  const flush = () => h.act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  it('a param with no sample value blocks Send until typed; then the request goes to the filled custom-verb path', async () => {
    const view = mount('/v1/widgets/{widgetId}:archive');
    const code = () => view.container.querySelector('.curl-example-code')!.textContent ?? '';
    assert.equal(sendButton(view.container).disabled, true);
    h.click(sendButton(view.container));
    await flush();
    assert.deepEqual(calls, [], 'nothing is fetched while a param is missing');
    assert.match(code(), /<widgetId>/);
    assert.doesNotMatch(code(), /\{widgetId\}/);
    type(view.container.querySelector<HTMLInputElement>('[data-testid="tryit-param-widgetId"]')!, 'w-123');
    assert.equal(sendButton(view.container).disabled, false);
    h.click(sendButton(view.container));
    await flush();
    assert.deepEqual(calls, ['http://127.0.0.1:4000/v1/widgets/w-123:archive']);
    view.unmount();
  });
});
