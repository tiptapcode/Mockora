import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderTemplate } from './template.js';

describe('renderTemplate', () => {
  it('renders now / uuid helpers', () => {
    const out = renderTemplate('{{now}} {{uuid}}', {});
    assert.match(out, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(out, /[0-9a-f-]{36}/i);
  });

  it('renders queryParam / bodyParam / header from context', () => {
    const out = renderTemplate(
      '{{queryParam "q"}}|{{bodyParam "name"}}|{{header "X-Id"}}',
      {
        query: { q: 'search' },
        body: { name: 'Ada' },
        headers: { 'X-Id': '42' }
      }
    );
    assert.equal(out, 'search|Ada|42');
  });

  it('renders faker helpers', () => {
    const email = renderTemplate('{{faker "email"}}', {});
    assert.match(email, /@example\.com$/);
    const name = renderTemplate('{{faker "name"}}', {});
    assert.ok(name.includes(' '));
    const phone = renderTemplate('{{faker "phone"}}', {});
    assert.match(phone, /^\+1-555-/);
  });

  it('renders oneOf / int / data helpers', () => {
    const one = renderTemplate('{{oneOf "a" "b" "c"}}', {});
    assert.ok(['a', 'b', 'c'].includes(one));
    const n = Number(renderTemplate('{{int 1 1}}', {}));
    assert.equal(n, 1);
    const data = renderTemplate('{{{data "users"}}}', {
      data: { users: [{ id: 1 }] }
    });
    assert.equal(JSON.parse(data)[0].id, 1);
  });

  it('returns original template on compile failure', () => {
    const bad = '{{#if';
    assert.equal(renderTemplate(bad, {}), bad);
  });
});
