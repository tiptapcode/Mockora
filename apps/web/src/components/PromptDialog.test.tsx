import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setupDom } from '../test/dom';

/** DE-1: a create dialog keeps itself open and shows the server's field error inline. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let mod: typeof import('./feedback/PromptDialog');
let api: typeof import('../lib/api');

function type(h: Harness, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')!.set!;
  h.act(() => {
    setter.call(input, value);
    input.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
  });
}

describe('PromptDialog field errors (DE-1)', () => {
  before(async () => {
    h = await setupDom();
    mod = await import('./feedback/PromptDialog');
    api = await import('../lib/api');
  });
  after(() => h.close());

  it('shows a 409 workspace_exists under Name, stays open, and closes once the retry succeeds', async () => {
    const calls: string[] = [];
    let result: Record<string, string> | null | undefined;
    function Opener() {
      const prompt = mod.usePrompt();
      return (
        <button
          type="button"
          onClick={async () => {
            result = await prompt({
              title: 'New workspace',
              fields: [{ name: 'name', label: 'Name', required: true, maxLength: 120 }],
              submit: async (values) => {
                calls.push(values.name!);
                if (values.name === 'Orders') {
                  const err = new api.ApiError('A workspace named "Orders" already exists in this organization', 409, 'workspace_exists', { field: 'name' });
                  return api.fieldErrorsFrom(err, ['name']);
                }
              }
            });
          }}
        >
          open
        </button>
      );
    }
    const view = h.mount(
      <mod.PromptProvider>
        <Opener />
      </mod.PromptProvider>
    );
    h.click(view.container.querySelector('button')!);
    const doc = h.dom.window.document;
    const input = doc.querySelector('.prompt-dialog input') as HTMLInputElement;
    // empty submit: a local required error, no call
    await h.act(async () => {
      doc.querySelector('.prompt-dialog')!.dispatchEvent(new h.dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(calls.length, 0);
    assert.match(doc.querySelector('.prompt-dialog [role="alert"]')!.textContent ?? '', /Name is required/);
    type(h, input, 'Orders');
    await h.act(async () => {
      doc.querySelector('.prompt-dialog')!.dispatchEvent(new h.dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(calls, ['Orders']);
    assert.ok(doc.querySelector('.prompt-dialog'), 'dialog stays open');
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.match(doc.querySelector('.prompt-dialog [role="alert"]')!.textContent ?? '', /already exists/);
    assert.ok(!(doc.body.textContent ?? '').includes('{"'), 'never raw JSON');
    type(h, input, 'Orders 2');
    assert.equal(input.getAttribute('aria-invalid'), null, 'typing clears the error');
    await h.act(async () => {
      doc.querySelector('.prompt-dialog')!.dispatchEvent(new h.dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(doc.querySelector('.prompt-dialog'), null);
    assert.deepEqual(result, { name: 'Orders 2' });
    view.unmount();
  });

  it('an error without a known field goes to the form, not a field', () => {
    const err = new api.ApiError('The server hit an error.', 500, 'internal_error', null);
    assert.deepEqual(api.fieldErrorsFrom(err, ['name']), { _form: 'The server hit an error.' });
  });
});
