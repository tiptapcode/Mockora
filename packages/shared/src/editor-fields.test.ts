import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDefaultEnvironment, normalizeEnvironment } from './index.js';

describe('A7 / ED-2: hidden editor fields are stripped on save', () => {
  it('X48: script and forward-mutate drop static status, headers and body', () => {
    const env = normalizeEnvironment({
      id: 'e1',
      name: 'x',
      routes: [
        {
          id: 'r1',
          method: 'GET',
          path: '/s',
          responses: [
            {
              id: 'a',
              mode: 'script',
              statusCode: 418,
              headers: [{ key: 'X-Hidden', value: '1' }],
              body: 'hidden',
              script: { source: 'export default () => ({ body: 1 })' }
            },
            {
              id: 'b',
              mode: 'forward-mutate',
              statusCode: 201,
              headers: [{ key: 'X-Hidden', value: '1' }],
              body: 'hidden',
              forwardMutate: { originBaseUrl: 'https://x', script: { source: 'x' } }
            },
            { id: 'c', mode: 'static', statusCode: 201, body: 'kept', headers: [] }
          ]
        }
      ]
    });
    const [a, b, c] = env.routes[0]!.responses;
    for (const r of [a!, b!]) {
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.headers, []);
      assert.equal(r.body, '');
    }
    assert.equal(a!.script?.source, 'export default () => ({ body: 1 })');
    assert.equal(c!.statusCode, 201);
    assert.equal(c!.body, 'kept');
  });
});

describe('A6: version', () => {
  it('new and legacy environments start at version 1; valid versions are kept', () => {
    assert.equal(createDefaultEnvironment().version, 1);
    assert.equal(normalizeEnvironment({ id: 'x', name: 'x' }).version, 1);
    assert.equal(normalizeEnvironment({ id: 'x', name: 'x', version: 7 }).version, 7);
    assert.equal(normalizeEnvironment({ id: 'x', name: 'x', version: -2 }).version, 1);
  });
});
