#!/usr/bin/env node
/** M4: header rows are validated at save (400 invalid_header with where). */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { json, postJson, startApi, testAdminKey } from './helpers.mjs';

const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

describe('header validation at save', () => {
  let api;
  let envId;
  const url = (p) => `${api.base}${p}`;
  before(async () => {
    api = await startApi({ port: 4506, env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY } });
    envId = (await postJson(url('/api/environments'), auth, { name: 'Headers', port: 4516, hostname: '127.0.0.1' })).body.id;
  });
  after(async () => {
    await api?.stop();
  });

  it('a bad name, a CRLF value or a non-Latin-1 value is 400 invalid_header with the row', async () => {
    const created = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': '*' },
      body: JSON.stringify({ method: 'GET', path: '/h' })
    });
    assert.equal(created.status, 201);
    const route = created.body.routes.find((r) => r.path === '/h');
    const respId = route.responses[0].id;
    for (const [header, pattern] of [
      [{ key: 'Bad Key', value: 'x' }, /not a valid header name/],
      [{ key: 'X-A', value: 'a\r\nb' }, /line break/],
      [{ key: 'X-A', value: 'ok \u2713 done' }, /Latin-1/]
    ]) {
      const r = await json(url(`/api/environments/${envId}/routes/${route.id}`), {
        method: 'PUT',
        headers: { ...auth, 'If-Match': '*' },
        body: JSON.stringify({ responses: [{ ...route.responses[0], headers: [{ key: 'Content-Type', value: 'text/plain' }, header] }] })
      });
      assert.equal(r.status, 400, JSON.stringify(header));
      assert.equal(r.body.reason, 'invalid_header');
      assert.equal(r.body.responseId, respId);
      assert.equal(r.body.index, 1);
      assert.match(r.body.error, pattern);
    }
    // a disabled row is never sent, so it may hold anything
    const ok = await json(url(`/api/environments/${envId}/routes/${route.id}`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': '*' },
      body: JSON.stringify({ responses: [{ ...route.responses[0], headers: [{ key: 'Bad Key', value: 'x', enabled: false }] }] })
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('environment headers and new routes are checked too', async () => {
    const env = await json(url(`/api/environments/${envId}`), { method: 'PUT', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ headers: [{ key: 'X Bad', value: '1' }] }) });
    assert.equal(env.status, 400);
    assert.equal(env.body.scope, 'environment');
    const post = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': '*' },
      body: JSON.stringify({ method: 'GET', path: '/h2', responses: [{ headers: [{ key: 'X-A', value: 'x\ny' }] }] })
    });
    assert.equal(post.status, 400);
    assert.equal(post.body.reason, 'invalid_header');
  });
});
