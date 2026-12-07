#!/usr/bin/env node
/**
 * DE-1: unhappy paths of data entry. Per entity: a duplicate, a missing field
 * and an invalid value answer 4xx with a reason and the field, never a 500.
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

const API_PORT = 4613;

describe('DE-1 data entry errors (server mode, file storage)', () => {
  let api;
  let orgId;
  let wsId;
  let envId;
  const adminSession = session(`adm-${randomUUID()}`, 'admin', 'adm@example.com');
  const post = (p, body, headers = admin) => json(`${api.base}${p}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const put = (p, body, headers = admin) => json(`${api.base}${p}`, { method: 'PUT', headers: { ...headers, 'If-Match': '*' }, body: JSON.stringify(body) });
  const expect = (r, status, reason, field) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    if (reason) assert.equal(r.body.reason, reason, JSON.stringify(r.body));
    if (field) assert.equal(r.body.field, field, JSON.stringify(r.body));
    if (status >= 400) assert.equal(typeof r.body.error, 'string');
  };

  before(async () => {
    api = await startApi({ port: API_PORT, env: { MOCKORA_ADMIN_API_KEY: ADMIN, MOCKORA_EMAIL_PROVIDER: 'log' } });
    const org = await post('/api/organizations', { name: `Org ${randomUUID().slice(0, 6)}` }, as(adminSession));
    assert.equal(org.status, 201, JSON.stringify(org.body));
    orgId = org.body.id;
    const ws = await post('/api/workspaces', { name: 'Orders', organizationId: orgId });
    assert.equal(ws.status, 201, JSON.stringify(ws.body));
    wsId = ws.body.id;
    const env = await post('/api/environments', { name: 'Entry', port: 4614, workspaceId: wsId });
    assert.equal(env.status, 201, JSON.stringify(env.body));
    envId = env.body.id;
  });
  after(async () => {
    await api?.stop();
  });

  it('organizations: duplicate 409 organization_exists, missing and too long 400 on name', async () => {
    const name = `Dup Org ${randomUUID().slice(0, 6)}`;
    expect(await post('/api/organizations', { name }, as(adminSession)), 201);
    expect(await post('/api/organizations', { name: ` ${name.toUpperCase()} ` }, as(adminSession)), 409, 'organization_exists', 'name');
    expect(await post('/api/organizations', {}, as(adminSession)), 400, 'validation_failed', 'name');
    expect(await post('/api/organizations', { name: 'x'.repeat(121) }, as(adminSession)), 400, 'validation_failed', 'name');
    const long = await post('/api/organizations', { name: 'x'.repeat(121) }, as(adminSession));
    assert.equal(long.body.error, 'name must be 1-120 characters');
  });

  it('workspaces: same name in the same org is 409 workspace_exists (any case); another org is fine', async () => {
    expect(await post('/api/workspaces', { name: 'Orders', organizationId: orgId }), 409, 'workspace_exists', 'name');
    expect(await post('/api/workspaces', { name: 'orders ', organizationId: orgId }), 409, 'workspace_exists', 'name');
    expect(await post('/api/workspaces', { name: '', organizationId: orgId }), 400, 'validation_failed', 'name');
    expect(await post('/api/workspaces', { name: 'X', organizationId: 'nope' }), 400, 'validation_failed', 'organizationId');
    const other = await post('/api/organizations', { name: `Other ${randomUUID().slice(0, 6)}` }, as(adminSession));
    expect(await post('/api/workspaces', { name: 'Orders', organizationId: other.body.id }), 201);
    // names with no ASCII letters still get distinct slugs
    expect(await post('/api/workspaces', { name: '日本', organizationId: orgId }), 201);
    expect(await post('/api/workspaces', { name: '中国', organizationId: orgId }), 201);
  });

  it('environments: colliding id 409 env_exists; bad id, port and folders 400 with the field', async () => {
    const id = `env-${randomUUID().slice(0, 8)}`;
    expect(await post('/api/environments', { id, name: 'A', workspaceId: wsId, port: 4615 }), 201);
    expect(await post('/api/environments', { id, name: 'B', workspaceId: wsId, port: 4616 }), 409, 'env_exists', 'id');
    const still = await json(`${api.base}/api/environments/${id}`, { headers: admin });
    assert.equal(still.body.environment.name, 'A');
    expect(await post('/api/environments', { id: 'bad id!', name: 'C', workspaceId: wsId }), 400, 'validation_failed', 'id');
    expect(await post('/api/environments', { name: 'D', workspaceId: wsId, port: 70000 }), 400, 'validation_failed', 'port');
    expect(await post('/api/environments', { name: 'E', workspaceId: wsId, port: '4617' }), 400, 'validation_failed', 'port');
    expect(await put(`/api/environments/${envId}`, { name: '' }), 400, 'validation_failed', 'name');
    expect(await put(`/api/environments/${envId}`, { folders: [{ id: 'f1', name: 'A' }, { id: 'f1', name: 'B' }] }), 400, 'validation_failed', 'folders[1].id');
    expect(await put(`/api/environments/${envId}`, { folders: [{ id: 'f2' }] }), 400, 'validation_failed', 'folders[0].name');
  });

  it('routes and responses: bad method, status code, duplicate ids and path are 400 with the field', async () => {
    expect(await post(`/api/environments/${envId}/routes`, { method: 'FETCH', path: '/a' }, { ...admin, 'If-Match': '*' }), 400, 'validation_failed', 'method');
    expect(
      await post(`/api/environments/${envId}/routes`, { method: 'GET', path: '/a', responses: [{ statusCode: 999, body: '' }] }, { ...admin, 'If-Match': '*' }),
      400,
      'validation_failed',
      'responses[0].statusCode'
    );
    expect(await post(`/api/environments/${envId}/routes`, { method: 'GET', path: '/a/{x}{y}' }, { ...admin, 'If-Match': '*' }), 400, 'invalid_route_path', 'path');
    const ok = await post(`/api/environments/${envId}/routes`, { method: 'GET', path: '/a' }, { ...admin, 'If-Match': '*' });
    expect(ok, 201);
    const route = ok.body.routes.find((r) => r.path === '/a');
    expect(await put(`/api/environments/${envId}`, { routes: [route, { ...route }] }), 400, 'validation_failed', 'routes[1].id');
    expect(await put(`/api/environments/${envId}/routes/${route.id}`, { responses: [{ ...route.responses[0], body: 42 }] }), 400, 'validation_failed', 'responses[0].body');
  });

  it('API keys: unknown role or workspace is 400 with the field', async () => {
    expect(await post('/api/auth/keys', { name: 'k', role: 'god' }, as(adminSession)), 400, 'validation_failed', 'role');
    expect(await post('/api/auth/keys', { name: 'k', role: 'viewer', workspaceId: 'nope' }, as(adminSession)), 400, 'validation_failed', 'workspaceId');
    expect(await post('/api/auth/keys', { name: 'k', role: 'viewer' }, as(adminSession)), 201);
  });

  it('personal tokens: missing name, bad scopes, unknown workspace and bad expiry are 400 with the field', async () => {
    expect(await post('/api/auth/tokens', { scopes: ['read'], workspaceId: wsId }, as(adminSession)), 400, 'validation_failed', 'name');
    expect(await post('/api/auth/tokens', { name: 't', scopes: ['root'], workspaceId: wsId }, as(adminSession)), 400, 'validation_failed', 'scopes');
    expect(await post('/api/auth/tokens', { name: 't', scopes: ['read'], workspaceId: 'nope' }, as(adminSession)), 400, 'validation_failed', 'workspaceId');
    expect(await post('/api/auth/tokens', { name: 't', scopes: ['read'], workspaceId: wsId, expiresInDays: 0 }, as(adminSession)), 400, 'validation_failed', 'expiresInDays');
  });

  it('invitations: bad role and bad email are 400 with the field; a repeat invite is never a 500', async () => {
    const base = { resourceType: 'environment', resourceId: envId, environmentId: envId };
    expect(await post('/api/invitations', { ...base, role: 'owner', emails: ['a@example.com'] }, as(adminSession)), 400, 'validation_failed', 'role');
    expect(await post('/api/invitations', { ...base, role: 'viewer', emails: ['not-an-email'] }, as(adminSession)), 400, 'validation_failed', 'emails');
    const first = await post('/api/invitations', { ...base, role: 'viewer', emails: ['rep@example.com'] }, as(adminSession));
    assert.ok(first.status < 300, JSON.stringify(first.body));
    const again = await post('/api/invitations', { ...base, role: 'viewer', emails: ['rep@example.com'] }, as(adminSession));
    assert.ok(again.status < 500, JSON.stringify(again.body));
  });

  it('a body that is not JSON is 400, not 500', async () => {
    const r = await json(`${api.base}/api/workspaces`, { method: 'POST', headers: admin, body: '{"name":' });
    assert.equal(r.status, 400);
  });
});
