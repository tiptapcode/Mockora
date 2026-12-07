import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setupDom } from '../test/dom';

/** All workspaces: the whole row opens the workspace; the name stays an accessible button. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let browser: typeof import('./WorkspacesBrowser');

const flush = () => h.act(async () => void (await new Promise((r) => setTimeout(r, 5))));

const WS = [
  { id: 'w1', organizationId: 'o1', name: 'Orders', slug: 'p', department: 'eng', createdAt: '', updatedAt: '', organizationName: 'Acme', environmentCount: 3, lastActivityAt: null },
  { id: 'w2', organizationId: 'o1', name: 'Search', slug: 's', department: null, createdAt: '', updatedAt: '', organizationName: 'Acme', environmentCount: 1, lastActivityAt: null }
];
const load = (async () => ({ workspaces: WS, nextCursor: null, total: 2, limit: 50 })) as unknown as typeof import('../lib/api').listWorkspacesPage;

describe('WorkspacesBrowser rows', () => {
  before(async () => {
    h = await setupDom();
    browser = await import('./WorkspacesBrowser');
  });
  after(() => h.close());

  async function mount(disabled = false) {
    const opened: string[] = [];
    const view = h.mount(<browser.WorkspacesBrowser organizations={[]} onOpen={(id) => opened.push(id)} onBack={() => undefined} load={load} debounceMs={0} disabled={disabled} />);
    await flush();
    const rows = [...view.container.querySelectorAll('tbody tr')] as HTMLElement[];
    return { view, opened, rows };
  }

  it('a click anywhere on the row opens that workspace', async () => {
    const { view, opened, rows } = await mount();
    h.click(rows[1]!.querySelectorAll('td')[1]!); // the organization cell
    h.click(rows[0]!.querySelectorAll('td')[2]!); // the environments cell
    assert.deepEqual(opened, ['w2', 'w1']);
    view.unmount();
  });

  it('the name is still a focusable button; Enter and Space open it once, not twice', async () => {
    const { view, opened, rows } = await mount();
    const name = rows[0]!.querySelector('button.ws-browser-open') as HTMLButtonElement;
    assert.equal(name.tagName, 'BUTTON');
    h.act(() => name.focus());
    assert.equal(h.dom.window.document.activeElement, name);
    // the browser turns Enter / Space on a button into one click
    h.act(() => void name.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    h.act(() => name.click());
    assert.deepEqual(opened, ['w1']);
    h.click(name);
    assert.deepEqual(opened, ['w1', 'w1'], 'one open per activation');
    view.unmount();
  });

  it('opens nothing while disabled, and the rows are not styled as clickable', async () => {
    const { view, opened, rows } = await mount(true);
    h.click(rows[0]!.querySelectorAll('td')[1]!);
    h.click(rows[0]!.querySelector('button')!);
    assert.deepEqual(opened, []);
    assert.equal(rows[0]!.classList.contains('is-clickable'), false);
    view.unmount();
  });

  it('selecting text in a row does not open it', async () => {
    const { view, opened, rows } = await mount();
    const doc = h.dom.window.document;
    const cell = rows[0]!.querySelectorAll('td')[1]!;
    const range = doc.createRange();
    range.selectNodeContents(cell);
    h.dom.window.getSelection()!.removeAllRanges();
    h.dom.window.getSelection()!.addRange(range);
    h.click(cell);
    assert.deepEqual(opened, []);
    h.dom.window.getSelection()!.removeAllRanges();
    h.click(cell);
    assert.deepEqual(opened, ['w1']);
    view.unmount();
  });
});
