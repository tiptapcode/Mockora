import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handleCrud, parseBucket } from './crud.js';

function req(method: string, params: Record<string, string> = {}, body?: unknown) {
  return { method, params, body } as any;
}

function res() {
  return {} as any;
}

describe('crud', () => {
  it('parseBucket returns [] on invalid JSON', () => {
    assert.deepEqual(parseBucket('not-json'), []);
    assert.deepEqual(parseBucket('[{"id":"1"}]'), [{ id: '1' }]);
  });

  it('lists, creates, reads, updates, deletes items', () => {
    const store = new Map<string, unknown>();

    let r = handleCrud(req('GET'), res(), store, 'users');
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, []);

    r = handleCrud(req('POST', {}, { name: 'Ada' }), res(), store, 'users');
    assert.equal(r.statusCode, 201);
    const id = (r.body as { id: string }).id;
    assert.ok(id);

    r = handleCrud(req('GET', { id }), res(), store, 'users');
    assert.equal(r.statusCode, 200);
    assert.equal((r.body as { name: string }).name, 'Ada');

    r = handleCrud(
      req('PATCH', { id }, { name: 'Ada Lovelace' }),
      res(),
      store,
      'users'
    );
    assert.equal(r.statusCode, 200);
    assert.equal((r.body as { name: string }).name, 'Ada Lovelace');

    r = handleCrud(req('DELETE', { id }), res(), store, 'users');
    assert.equal(r.statusCode, 204);

    r = handleCrud(req('GET', { id }), res(), store, 'users');
    assert.equal(r.statusCode, 404);
  });

  it('returns 405 for unsupported method', () => {
    const store = new Map<string, unknown>();
    const r = handleCrud(req('OPTIONS'), res(), store, 'users');
    assert.equal(r.statusCode, 405);
  });
});
