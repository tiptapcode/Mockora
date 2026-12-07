import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import { errorHandler } from './middleware.js';

async function serve(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

describe('errorHandler (R3-3)', () => {
  it('never returns an internal error message, in any mode; 4xx keeps its message; every answer has a request id', async () => {
    const app = express();
    const internal = 'Cannot read properties of undefined (reading \'toLowerCase\') at /srv/store.ts:250';
    app.get('/boom', () => {
      throw new Error(internal);
    });
    app.get('/client', () => {
      throw Object.assign(new Error('Missing route param: id'), { status: 400 });
    });
    app.get('/odd', () => {
      throw Object.assign(new Error(internal), { status: 'teapot' });
    });
    app.use(errorHandler);
    const { base, close } = await serve(app);
    const errors: string[] = [];
    const origErr = console.error;
    const origLog = console.log;
    console.error = (line: unknown) => errors.push(String(line));
    console.log = () => {};
    const prev = process.env.NODE_ENV;
    try {
      for (const mode of ['development', 'test', 'production']) {
        process.env.NODE_ENV = mode;
        for (const p of ['/boom', '/odd']) {
          const r = await fetch(`${base}${p}`);
          const text = await r.text();
          assert.equal(r.status, 500, mode);
          assert.equal(text.includes('toLowerCase'), false, `${mode} ${p}: ${text}`);
          assert.equal(text.includes('store.ts'), false);
          const body = JSON.parse(text);
          assert.equal(body.error, 'Internal Server Error');
          assert.equal(body.reason, 'internal_error');
          assert.match(body.requestId, /^[0-9a-f-]{36}$/);
          assert.equal(r.headers.get('x-request-id'), body.requestId);
          // logged server-side with the same id
          assert.ok(errors.some((l) => l.includes(body.requestId) && l.includes('toLowerCase')), 'logged with request id');
        }
        const c = await fetch(`${base}/client`);
        assert.equal(c.status, 400);
        const cb = await c.json();
        assert.equal(cb.error, 'Missing route param: id');
        assert.ok(cb.requestId);
      }
    } finally {
      process.env.NODE_ENV = prev;
      console.error = origErr;
      console.log = origLog;
      await close();
    }
  });
});

describe('DE-1 database errors map to client errors', () => {
  it('unique, foreign key, not null, bad value and busy errors get a reason and field', async () => {
    const { mapDatabaseError, withDbRetry } = await import('./http-errors.js');
    const pg = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error('db'), { code, ...extra });
    const dup = mapDatabaseError(pg('23505', { constraint: 'workspaces_organization_id_slug_key', detail: 'Key (organization_id, slug)=(x, y) already exists.' }));
    assert.deepEqual([dup?.status, dup?.reason, dup?.extra.field], [409, 'workspace_exists', 'name']);
    const other = mapDatabaseError(pg('23505', { constraint: 'x_key', detail: 'Key (token_prefix)=(abc) already exists.' }));
    assert.deepEqual([other?.status, other?.reason, other?.extra.field], [409, 'conflict', 'tokenPrefix']);
    const fk = mapDatabaseError(pg('23503', { detail: 'Key (workspace_id)=(w) is not present in table "workspaces".' }));
    assert.deepEqual([fk?.status, fk?.reason, fk?.extra.field], [400, 'invalid_reference', 'workspaceId']);
    const inUse = mapDatabaseError(pg('23503', { detail: 'Key (id)=(w) is still referenced from table "environments".' }));
    assert.deepEqual([inUse?.status, inUse?.reason], [409, 'in_use']);
    const nn = mapDatabaseError(pg('23502', { column: 'name' }));
    assert.deepEqual([nn?.status, nn?.reason, nn?.extra.field], [400, 'validation_failed', 'name']);
    assert.equal(mapDatabaseError(pg('22P02'))?.status, 400);
    assert.equal(mapDatabaseError(pg('40001'))?.status, 503);
    assert.equal(mapDatabaseError(new Error('plain')), null);
    assert.equal(mapDatabaseError(Object.assign(new Error('io'), { code: 'EPIPE' })), null);
    let calls = 0;
    const out = await withDbRetry(async () => {
      calls++;
      if (calls < 3) throw pg('40P01');
      return 'ok';
    });
    assert.deepEqual([out, calls], ['ok', 3]);
  });

  it('the error handler answers the mapped status and body', async () => {
    const app = express();
    app.get('/dup', () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint "organizations_slug_key"'), { code: '23505', constraint: 'organizations_slug_key' });
    });
    app.use(errorHandler);
    const { base, close } = await serve(app);
    try {
      const r = await fetch(`${base}/dup`);
      assert.equal(r.status, 409);
      const body = (await r.json()) as Record<string, unknown>;
      assert.equal(body.reason, 'organization_exists');
      assert.equal(body.field, 'name');
      assert.ok(!String(body.error).includes('unique constraint'));
    } finally {
      await close();
    }
  });
});
