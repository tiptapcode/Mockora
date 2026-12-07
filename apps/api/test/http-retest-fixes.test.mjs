#!/usr/bin/env node
/**
 * PR #13 retest items:
 * - R2: PUT /data (and a whole-env data replace) needs the destructive scope for every token.
 * - Shares cannot change the proxy target, hostname, port, TLS or a forward-mutate origin URL.
 * - The bootstrap admin key keeps its principal id across a file-mode restart,
 *   so invitations it created still accept.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...extra });
function session(sub, role, email) {
  const iat = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ sub, role, email, emailVerified: true, name: sub, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
  return ['mks', body, createHmac('sha256', ADMIN).update(body).digest('base64url')].join('.');
}
const tokenOf = (link) => decodeURIComponent(new URL(link).hash.replace(/^#token=/, ''));
const API_PORT = 4618;

describe('retest fixes (server mode, file storage)', () => {
  let api;
  let ws;
  let env;
  const vi = session(`vi-${randomUUID()}`, 'viewer', 'vi@example.com');
  const apiEnv = { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_EMAIL_PROVIDER: 'log', MOCKORA_PUBLIC_URL: 'https://studio.example.com' };
  const url = (p) => `${api.base}${p}`;

  before(async () => {
    api = await startApi({ port: API_PORT, env: apiEnv });
    ws = (await json(url('/api/environments'), { headers: admin })).body.workspaces[0].id;
    const created = await json(url('/api/environments'), { method: 'POST', headers: admin, body: JSON.stringify({ name: 'Retest', port: 4619, workspaceId: ws }) });
    env = created.body.id;
    const inv = await json(url('/api/invitations'), { method: 'POST', headers: admin, body: JSON.stringify({ resourceType: 'environment', resourceId: env, environmentId: env, emails: ['vi@example.com'], role: 'editor' }) });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    const acc = await json(url('/api/invitations/accept'), { method: 'POST', headers: as(vi), body: JSON.stringify({ token: tokenOf(inv.body.invitations[0].link) }) });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
  });
  after(async () => {
    await api?.stop();
  });

  it('R2: a write-scoped token cannot replace data buckets (PUT /data or PUT env data); destructive can', async () => {
    const mk = async (scopes) => (await json(url('/api/auth/tokens'), { method: 'POST', headers: admin, body: JSON.stringify({ name: `t-${scopes.join('-')}`, scopes, workspaceId: ws }) })).body.secret;
    const write = await mk(['read', 'write']);
    const destructive = await mk(['read', 'write', 'destructive']);
    const buckets = [{ id: 'b1', name: 'b1', value: '[]' }];
    const w = await json(url(`/api/environments/${env}/data`), { method: 'PUT', headers: as(write, { 'If-Match': '*' }), body: JSON.stringify(buckets) });
    assert.equal(w.status, 403, JSON.stringify(w.body));
    assert.equal(w.body.reason, 'forbidden_scope');
    const viaEnv = await json(url(`/api/environments/${env}`), { method: 'PUT', headers: as(write, { 'If-Match': '*' }), body: JSON.stringify({ data: buckets }) });
    assert.equal(viaEnv.status, 403, JSON.stringify(viaEnv.body));
    const d = await json(url(`/api/environments/${env}/data`), { method: 'PUT', headers: as(destructive, { 'If-Match': '*' }), body: JSON.stringify(buckets) });
    assert.equal(d.status, 200, JSON.stringify(d.body));
  });

  it('shares cannot change proxy target, hostname, port or TLS; unchanged values and other fields are fine', async () => {
    const current = (await json(url(`/api/environments/${env}`), { headers: admin })).body.environment;
    const put = (body) => json(url(`/api/environments/${env}`), { method: 'PUT', headers: as(vi, { 'If-Match': '*' }), body: JSON.stringify(body) });
    for (const body of [
      { proxy: { ...current.proxy, enabled: true, targetUrl: 'http://169.254.169.254' } },
      { hostname: 'mock.internal.example' },
      { port: 4620 }
    ]) {
      const r = await put(body);
      assert.equal(r.status, 403, `${JSON.stringify(body)} -> ${JSON.stringify(r.body)}`);
    }
    const ok = await put({ name: 'Renamed by share', proxy: current.proxy, hostname: current.hostname, port: current.port });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('shares cannot set a forward-mutate origin URL on a route', async () => {
    const r = await json(url(`/api/environments/${env}/routes`), {
      method: 'POST',
      headers: as(vi, { 'If-Match': '*' }),
      body: JSON.stringify({ method: 'GET', path: '/fwd', responses: [{ id: 'r1', statusCode: 200, mode: 'forward-mutate', forwardMutate: { originBaseUrl: 'http://169.254.169.254', script: { source: '' } } }] })
    });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    const plain = await json(url(`/api/environments/${env}/routes`), { method: 'POST', headers: as(vi, { 'If-Match': '*' }), body: JSON.stringify({ method: 'GET', path: '/plain' }) });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
  });

  it('an invitation created with the bootstrap admin key still accepts after a restart', async () => {
    const ana = session(`ana-${randomUUID()}`, 'viewer', 'ana@example.com');
    const inv = await json(url('/api/invitations'), { method: 'POST', headers: admin, body: JSON.stringify({ resourceType: 'environment', resourceId: env, environmentId: env, emails: ['ana@example.com'], role: 'viewer' }) });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    await api.stop({ keepData: true });
    api = await startApi({ port: API_PORT, env: apiEnv, dataDir: api.dataDir });
    const acc = await json(url('/api/invitations/accept'), { method: 'POST', headers: as(ana), body: JSON.stringify({ token: tokenOf(inv.body.invitations[0].link) }) });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
  });
});
