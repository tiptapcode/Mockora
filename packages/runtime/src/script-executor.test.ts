import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeHandler, ScriptTimeoutError } from './script-executor.js';

const event = {
  method: 'GET',
  path: '/x',
  headers: {},
  query: {},
  body: null,
  params: {}
};

describe('executeHandler', () => {
  it('runs a simple handler and returns JSON body', async () => {
    const result = await executeHandler(
      `export default async function handler(event) {
        return { statusCode: 201, body: { ok: true, path: event.path } };
      }`,
      event,
      { environmentId: 'e1', routeId: 'r1' }
    );
    assert.equal(result.statusCode, 201);
    assert.deepEqual(result.body, { ok: true, path: '/x' });
  });

  it('times out long handlers', async () => {
    await assert.rejects(
      () =>
        executeHandler(
          `export default async function handler() {
            await new Promise((r) => setTimeout(r, 5000));
            return { statusCode: 200, body: {} };
          }`,
          event,
          { environmentId: 'e1', routeId: 'r1' },
          200
        ),
      (err: unknown) => err instanceof ScriptTimeoutError
    );
  });
});
