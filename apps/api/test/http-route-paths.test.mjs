#!/usr/bin/env node
/** RP-1: route paths with custom verbs and special characters; one bad route never stops a start. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, postJson, startApi, testAdminKey } from './helpers.mjs';

const KEY = testAdminKey();
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const API_PORT = 4611;
const MOCK_PORT = 4612;

const VERB_SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'custom-verb', version: '1' },
  paths: {
    '/v1/accounts/{accountId}/widgets/{widgetId}:archive': { post: { responses: { 200: { description: 'ok', content: { 'application/json': { example: { archived: true } } } } } } },
    '/v1/accounts/{accountId}/widgets/{widgetId}:restore': { post: { responses: { 200: { description: 'ok', content: { 'application/json': { example: { restored: true } } } } } } },
    '/v1/accounts/{accountId}/widgets:batchDelete': { post: { responses: { 204: { description: 'gone' } } } }
  }
});

describe('RP-1 route paths over HTTP', () => {
  let api;
  let envId;
  const url = (p) => `${api.base}${p}`;
  const env = { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY };

  before(async () => {
    api = await startApi({ port: API_PORT, env });
    envId = (await postJson(url('/api/environments'), auth, { name: 'Verbs', port: MOCK_PORT, hostname: '127.0.0.1' })).body.id;
  });
  after(async () => {
    await json(url(`/api/environments/${envId}/stop`), { method: 'POST', headers: auth }).catch(() => undefined);
    await api?.stop();
  });

  it('imports a custom-verb spec, starts, and serves :archive and :restore separately', async () => {
    const imp = await postJson(url(`/api/environments/${envId}/import/openapi`), auth, { source: VERB_SPEC });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    const start = await json(url(`/api/environments/${envId}/start`), { method: 'POST', headers: auth });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    assert.equal(start.body.running, true);
    assert.equal(start.body.skippedRoutes, undefined);
    const d = await json(`http://127.0.0.1:${MOCK_PORT}/v1/accounts/me/widgets/w1:archive`, { method: 'POST' });
    assert.deepEqual(d.body, { archived: true });
    const e = await json(`http://127.0.0.1:${MOCK_PORT}/v1/accounts/me/widgets/w1:restore`, { method: 'POST' });
    assert.deepEqual(e.body, { restored: true });
  });

  it('a path that can never match is 400 invalid_route_path naming the route (create, update, env save, import)', async () => {
    const post = await json(url(`/api/environments/${envId}/routes`), { method: 'POST', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ method: 'GET', path: '/bad/{a}{b}' }) });
    assert.equal(post.status, 400);
    assert.equal(post.body.reason, 'invalid_route_path');
    assert.equal(post.body.field, 'path');
    assert.match(post.body.error, /GET \/bad\/\{a\}\{b\}/);
    const current = (await json(url(`/api/environments/${envId}`), { headers: auth })).body.environment;
    const route = current.routes[0];
    const put = await json(url(`/api/environments/${envId}/routes/${route.id}`), { method: 'PUT', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ path: '/a?b' }) });
    assert.equal(put.status, 400);
    assert.equal(put.body.routeId, route.id);
    const whole = await json(url(`/api/environments/${envId}`), { method: 'PUT', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ routes: [...current.routes, { ...route, id: 'new-one', path: '/x/{y' }] }) });
    assert.equal(whole.status, 400);
    assert.equal(whole.body.reason, 'invalid_route_path');
    const spec = JSON.stringify({ openapi: '3.0.0', info: { title: 't', version: '1' }, paths: { '/x/{a}{b}': { get: { responses: { 200: { description: 'ok' } } } } } });
    const imp = await postJson(url(`/api/environments/${envId}/import/openapi`), auth, { source: spec });
    assert.equal(imp.status, 400);
    assert.equal(imp.body.reason, 'invalid_route_path');
    assert.equal(imp.body.path, '/x/{a}{b}');
  });

  it('a legacy invalid route stored before validation is skipped and reported at start, never a 500', async () => {
    await json(url(`/api/environments/${envId}/stop`), { method: 'POST', headers: auth });
    await api.stop({ keepData: true });
    const file = path.join(api.dataDir, 'environments.json');
    const envs = JSON.parse(readFileSync(file, 'utf8'));
    const target = envs.find((e) => e.id === envId);
    target.routes[0].path = '/legacy/{a}{b}';
    writeFileSync(file, JSON.stringify(envs, null, 2));
    api = await startApi({ port: API_PORT, env, dataDir: api.dataDir });
    const start = await json(url(`/api/environments/${envId}/start`), { method: 'POST', headers: auth });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    assert.equal(start.body.running, true);
    assert.equal(start.body.skippedRoutes.length, 1);
    assert.equal(start.body.skippedRoutes[0].reason, 'invalid_route_path');
    assert.equal(start.body.skippedRoutes[0].path, '/legacy/{a}{b}');
    // the rest still serves
    const e = await json(`http://127.0.0.1:${MOCK_PORT}/v1/accounts/me/widgets/w1:restore`, { method: 'POST' });
    assert.equal(e.status, 200);
    // an unrelated whole-env save is not blocked by the legacy route
    const current = (await json(url(`/api/environments/${envId}`), { headers: auth })).body.environment;
    const save = await json(url(`/api/environments/${envId}`), { method: 'PUT', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ routes: current.routes, name: 'Gmail renamed' }) });
    assert.equal(save.status, 200, JSON.stringify(save.body));
  });
});

describe('repeated slashes in the base path collapse', () => {
  let api;
  let envId;
  const url = (p) => `${api.base}${p}`;
  const MOCK = 4626;
  before(async () => {
    api = await startApi({ port: 4627, env: { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY } });
  });
  after(async () => {
    if (envId) await json(url(`/api/environments/${envId}/stop`), { method: 'POST', headers: auth }).catch(() => undefined);
    await api?.stop();
  });

  it('//api//v1// is stored and served as /api/v1', async () => {
    const created = await postJson(url('/api/environments'), auth, { name: 'Slashes', port: MOCK, hostname: '127.0.0.1', endpointPrefix: '//api//v1//' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    envId = created.body.id;
    assert.equal(created.body.endpointPrefix, '/api/v1');
    const route = await json(url(`/api/environments/${envId}/routes`), { method: 'POST', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ method: 'GET', path: '/sec' }) });
    assert.equal(route.status, 201, JSON.stringify(route.body));
    const put = await json(url(`/api/environments/${envId}`), { method: 'PUT', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ endpointPrefix: '/x//y///' }) });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const got = await json(url(`/api/environments/${envId}`), { headers: auth });
    assert.equal((got.body.environment ?? got.body).endpointPrefix, '/x/y');
    await json(url(`/api/environments/${envId}`), { method: 'PUT', headers: { ...auth, 'If-Match': '*' }, body: JSON.stringify({ endpointPrefix: '//api//v1//' }) });
    const start = await json(url(`/api/environments/${envId}/start`), { method: 'POST', headers: auth });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    assert.equal((await fetch(`http://127.0.0.1:${MOCK}/api/v1/sec`)).status, 200);
  });
});
