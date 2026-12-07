import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Organization } from '@mockora/shared';
import { setupDom } from '../test/dom';

/** Issue 3: a searchable org switcher that copes with hundreds of organizations. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let mod: typeof import('./OrgSwitcher');
let browser: typeof import('./WorkspacesBrowser');
let recents: typeof import('../lib/recents');

const ORGS: Organization[] = Array.from({ length: 340 }, (_, i) => ({
  id: `o${i}`,
  name: `${i % 4 === 0 ? 'Acme' : 'Org'} ${String(i).padStart(3, '0')}`,
  slug: `o${i}`,
  createdAt: '',
  updatedAt: ''
}));

const VIEWPORT = 352;

/** A server stand-in with the API's paging rules (name sort, q filter, opaque cursor). */
function fakeOrgServer() {
  const calls: Array<{ q?: string; cursor?: string | null }> = [];
  const load = async (opts: { q?: string; cursor?: string | null; limit?: number }) => {
    calls.push({ q: opts.q, cursor: opts.cursor });
    const q = (opts.q ?? '').toLowerCase();
    const all = ORGS.filter((o) => o.name.toLowerCase().includes(q));
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const limit = opts.limit ?? 50;
    const page = all.slice(start, start + limit);
    return {
      organizations: page.map((o) => ({ ...o, workspaceCount: 2 })),
      nextCursor: start + limit < all.length ? String(start + limit) : null,
      total: all.length,
      limit
    };
  };
  return { calls, load: load as unknown as typeof import('../lib/api').listOrganizationsPage };
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await h.act(async () => new Promise((r) => setTimeout(r, 0)));
};
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')!.set!;
  h.act(() => {
    setter.call(input, value);
    input.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
  });
}

function scrollListNearEnd(list: HTMLElement) {
  const spacer = list.querySelector('.org-switcher-spacer') as HTMLElement | null;
  const total = parseFloat(spacer?.style.height || '0');
  h.act(() => {
    list.scrollTop = Math.max(0, total - 40);
    list.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: true }));
  });
}

describe('OrgSwitcher (issue 3)', () => {
  before(async () => {
    h = await setupDom();
    mod = await import('./OrgSwitcher');
    browser = await import('./WorkspacesBrowser');
    recents = await import('../lib/recents');
  });
  after(() => h.close());

  function mount(current = 'o5') {
    const server = fakeOrgServer();
    const picked: string[] = [];
    const view = h.mount(
      <mod.OrgSwitcher
        currentId={current}
        organizations={ORGS}
        onSelect={(id) => picked.push(id)}
        load={server.load}
        debounceMs={0}
        viewportHeight={VIEWPORT}
      />
    );
    const input = view.container.querySelector('[role="combobox"]') as HTMLInputElement;
    const options = () => [...view.container.querySelectorAll('[role="option"]')] as HTMLElement[];
    const list = () => view.container.querySelector('[role="listbox"]') as HTMLElement;
    return { view, input, options, list, picked, server };
  }

  it('is a combobox showing the current org; opening virtualizes the first page (no Load more)', async () => {
    const { view, input, options } = mount();
    assert.equal(input.value, 'Org 005');
    assert.equal(input.getAttribute('aria-expanded'), 'false');
    h.act(() => input.focus());
    await flush();
    assert.equal(input.getAttribute('aria-expanded'), 'true');
    const listbox = view.container.querySelector('[role="listbox"]')!;
    assert.equal(input.getAttribute('aria-controls'), listbox.id);
    const n = options().length;
    assert.ok(n > 0 && n < 50, `expected a window of rows, got ${n}`);
    assert.equal(view.container.querySelector('.org-switcher-more'), null);
    assert.ok(!options().some((o) => /Load more/i.test(o.textContent ?? '')));
    assert.match(view.container.textContent ?? '', /Showing 50 of 340/);
    // a long name is cut with an ellipsis, so the full text is on the row's tooltip
    for (const o of options()) {
      const name = o.querySelector('.org-switcher-name')?.textContent ?? '';
      assert.ok(name && (o.getAttribute('title') ?? '').startsWith(name), `row "${name}" has a title with its full name`);
    }
    // every row is the virtual list's fixed height, whatever its text
    const heights = new Set(options().map((o) => (o.parentElement as HTMLElement).style.height));
    assert.equal(heights.size, 1, 'one row height');
    assert.match([...heights][0]!, /^\d+px$/);
    view.unmount();
  });

  it('type-ahead searches on the server; arrows, Enter and Escape work from the keyboard', async () => {
    const { view, input, options, picked, server } = mount();
    h.act(() => input.focus());
    await flush();
    type(input, 'acme 01');
    await flush();
    assert.equal(server.calls.at(-1)!.q, 'acme 01');
    assert.deepEqual(options().map((o) => o.querySelector('.org-switcher-name')?.textContent), ['Acme 012', 'Acme 016']);
    h.key(input, { key: 'ArrowDown' });
    assert.equal(input.getAttribute('aria-activedescendant'), options()[1]!.id);
    assert.equal(options()[1]!.getAttribute('aria-selected'), 'true');
    h.key(input, { key: 'Enter' });
    assert.deepEqual(picked, ['o16']);
    assert.equal(input.getAttribute('aria-expanded'), 'false');
    h.act(() => input.focus());
    await flush();
    h.key(input, { key: 'Escape' });
    assert.equal(input.getAttribute('aria-expanded'), 'false');
    assert.equal(input.value, 'Org 005', 'Escape restores the current org');
    view.unmount();
  });

  it('the next page loads on scroll near the end of the virtual list', async () => {
    const { view, input, options, list, server } = mount();
    h.act(() => input.focus());
    await flush();
    assert.equal(server.calls.at(-1)!.cursor, null);
    scrollListNearEnd(list());
    await flush();
    assert.equal(server.calls.at(-1)!.cursor, '50');
    assert.match(view.container.textContent ?? '', /Showing 100 of 340/);
    assert.ok(options().length < 80, 'the DOM still holds only a window of rows');
    view.unmount();
  });

  it('keyboard navigation through virtualized rows keeps aria-activedescendant on a rendered option', async () => {
    const { view, input, options } = mount();
    h.act(() => input.focus());
    await flush();
    const firstPage = options().map((o) => o.querySelector('.org-switcher-name')?.textContent);
    assert.ok(firstPage.length < 50);
    h.key(input, { key: 'End' });
    await flush();
    const activeId = input.getAttribute('aria-activedescendant');
    assert.ok(activeId);
    const activeEl = h.dom.window.document.getElementById(activeId!);
    assert.ok(activeEl, 'the active option stays in the document after End');
    assert.equal(activeEl!.getAttribute('aria-selected'), 'true');
    assert.equal(activeEl!.getAttribute('data-index'), '49');
    assert.equal(activeEl!.querySelector('.org-switcher-name')?.textContent, ORGS[49]!.name);
    // ArrowUp from the last loaded row still points at a rendered option
    h.key(input, { key: 'ArrowUp' });
    await flush();
    const upId = input.getAttribute('aria-activedescendant');
    const upEl = h.dom.window.document.getElementById(upId!);
    assert.ok(upEl);
    assert.equal(upEl!.getAttribute('data-index'), '48');
    assert.ok(options().length < 50, 'navigating does not materialize the full page');
    view.unmount();
  });

  it('recent organizations stay pinned under Recent and are not duplicated', async () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    recents.pushRecent(recents.RECENT_ORGS_KEY, { id: 'o300', name: 'Org 300' }, 8, store, 1);
    recents.pushRecent(recents.RECENT_ORGS_KEY, { id: 'o7', name: 'Org 007' }, 8, store, 2);
    const server = fakeOrgServer();
    const view = h.mount(
      <mod.OrgSwitcher
        currentId="o5"
        organizations={ORGS}
        onSelect={() => undefined}
        load={server.load}
        debounceMs={0}
        viewportHeight={VIEWPORT}
        storage={store}
      />
    );
    const input = view.container.querySelector('[role="combobox"]') as HTMLInputElement;
    const options = () => [...view.container.querySelectorAll('[role="option"]')] as HTMLElement[];
    h.act(() => input.focus());
    await flush();
    assert.match(view.container.textContent ?? '', /Recent/);
    assert.match(view.container.textContent ?? '', /All organizations/);
    const names = options().map((o) => o.querySelector('.org-switcher-name')?.textContent);
    assert.deepEqual(names.slice(0, 2), ['Org 007', 'Org 300']);
    assert.equal(names.filter((n) => n === 'Org 007').length, 1);
    assert.equal(names.filter((n) => n === 'Org 300').length, 1);
    view.unmount();
  });

  it('search resets the list to the first page of matches', async () => {
    const { view, input, options, list, server } = mount();
    h.act(() => input.focus());
    await flush();
    scrollListNearEnd(list());
    await flush();
    assert.equal(server.calls.at(-1)!.cursor, '50');
    type(input, 'acme 01');
    await flush();
    assert.equal(server.calls.at(-1)!.q, 'acme 01');
    assert.equal(server.calls.at(-1)!.cursor, null, 'a new search starts at page 1');
    assert.deepEqual(options().map((o) => o.querySelector('.org-switcher-name')?.textContent), ['Acme 012', 'Acme 016']);
    assert.ok(!options().some((o) => /Org 000/.test(o.textContent ?? '')), 'previous pages are dropped');
    assert.ok(!(view.container.textContent ?? '').includes('Showing 100 of 340'));
    view.unmount();
  });

  it('recent organizations come first when nothing is typed', async () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    recents.pushRecent(recents.RECENT_ORGS_KEY, { id: 'o300', name: 'Org 300' }, 8, store, 1);
    recents.pushRecent(recents.RECENT_ORGS_KEY, { id: 'o7', name: 'Org 007' }, 8, store, 2);
    assert.deepEqual(recents.readRecents(recents.RECENT_ORGS_KEY, store).map((r) => r.id), ['o7', 'o300']);
    recents.pushRecent(recents.RECENT_ORGS_KEY, { id: 'o300', name: 'Org 300' }, 8, store, 3);
    assert.deepEqual(recents.readRecents(recents.RECENT_ORGS_KEY, store).map((r) => r.id), ['o300', 'o7'], 'no duplicates, newest first');
    const ws = [
      { id: 'a', updatedAt: '2026-01-01' },
      { id: 'b', updatedAt: '2026-03-01' },
      { id: 'c', updatedAt: '2026-02-01' }
    ];
    assert.deepEqual(recents.recentWorkspaces(ws, [{ id: 'c', name: 'C', at: 1 }, { id: 'gone', name: 'X', at: 0 }], 3).map((w) => w.id), ['c', 'b', 'a']);
  });

  it('WorkspacesBrowser searches, sorts and pages on the server with Previous and Next', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const all = Array.from({ length: 120 }, (_, i) => ({
      id: `w${i}`,
      organizationId: 'o1',
      name: `Space ${String(i).padStart(3, '0')}`,
      slug: `w${i}`,
      department: 'eng',
      createdAt: '',
      updatedAt: '',
      organizationName: 'Org',
      environmentCount: i % 3,
      lastActivityAt: null
    }));
    const load = (async (opts: { q?: string; sort?: string; cursor?: string | null; limit?: number }) => {
      calls.push({ ...opts, signal: undefined });
      const rows = all.filter((w) => w.name.toLowerCase().includes((opts.q ?? '').toLowerCase()));
      const start = opts.cursor ? Number(opts.cursor) : 0;
      return { workspaces: rows.slice(start, start + 50), nextCursor: start + 50 < rows.length ? String(start + 50) : null, total: rows.length, limit: 50 };
    }) as unknown as typeof import('../lib/api').listWorkspacesPage;
    const opened: string[] = [];
    const view = h.mount(<browser.WorkspacesBrowser organizations={[]} onOpen={(id) => opened.push(id)} onBack={() => undefined} load={load} debounceMs={0} />);
    await flush();
    const rows = () => [...view.container.querySelectorAll('tbody tr')];
    const button = (label: string) => [...view.container.querySelectorAll('button')].find((b) => b.textContent === label)!;
    assert.equal(rows().length, 50);
    assert.match(view.container.textContent ?? '', /1–50 of 120/);
    assert.equal(calls[0]!.sort, 'recent');
    h.click(button('Next'));
    await flush();
    assert.equal(calls.at(-1)!.cursor, '50');
    assert.match(view.container.textContent ?? '', /51–100 of 120/);
    h.click(button('Next'));
    await flush();
    assert.equal(rows().length, 20);
    assert.equal(button('Next').disabled, true);
    h.click(button('Previous'));
    await flush();
    assert.equal(calls.at(-1)!.cursor, '50');
    const search = view.container.querySelector('input[type="search"]') as HTMLInputElement;
    type(search, 'space 11');
    await flush();
    assert.equal(calls.at(-1)!.cursor, null, 'a new search starts at page 1');
    assert.equal(calls.at(-1)!.q, 'space 11');
    assert.equal(rows().length, 10);
    h.click(view.container.querySelector('.ws-browser-open')!);
    assert.deepEqual(opened, ['w110']);
    view.unmount();
  });
});
