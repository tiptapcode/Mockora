#!/usr/bin/env node
/**
 * DE-1 / R3 in Postgres mode: a duplicate workspace or organization is 409
 * with the field (never the raw unique-constraint 500), also when the row was
 * written behind this instance's cache; a colliding environment id is 409
 * env_exists and a non-UUID id is 400. Needs MOCKORA_TEST_DATABASE_URL (npm run
 * test:integration); skipped otherwise.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, it } from 'node:test';
import { TEST_DATABASE_URL, createTestDatabase, json, startApi, testAdminKey } from './helpers.mjs';
import { gatedDescribe } from './gate.mjs';

const KEY = testAdminKey();
const admin = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const missing = !TEST_DATABASE_URL ? 'MOCKORA_TEST_DATABASE_URL not set (run npm run test:integration)' : false;

function session(sub, role, email) {
  const iat = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ sub, role, email, emailVerified: true, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
  return ['mks', body, createHmac('sha256', KEY).update(body).digest('base64url')].join('.');
}

gatedDescribe('Postgres mode: data entry conflicts (DE-1 / R3)', missing, () => {
  let db;
  let api;
  let orgId;
  const adminSession = { Authorization: `Bearer ${session(`adm-${randomUUID()}`, 'admin', 'adm@example.com')}`, 'content-type': 'application/json' };
  const post = (p, body, headers = admin) => json(`${api.base}${p}`, { method: 'POST', headers, body: JSON.stringify(body) });

  before(async () => {
    db = await createTestDatabase('mockora_entry');
    api = await startApi({ port: 4617, env: { DATABASE_URL: db.url, MOCKORA_ADMIN_API_KEY: KEY, MOCKORA_BIND_HOST: '127.0.0.1' } });
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    assert.equal(list.body.store.mode, 'postgres');
    orgId = list.body.workspaces[0].organizationId;
  });
  after(async () => {
    await api?.stop();
    await db?.drop();
  });

  it('a duplicate workspace in one org is 409 workspace_exists, not a unique-constraint 500', async () => {
    assert.equal((await post('/api/workspaces', { name: 'Dup WS', organizationId: orgId })).status, 201);
    const again = await post('/api/workspaces', { name: 'Dup WS', organizationId: orgId });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.reason, 'workspace_exists');
    assert.equal(again.body.field, 'name');
  });

  it('names that differ only by Unicode form, case or spacing are 409, in Postgres too (name_key)', async () => {
    assert.equal((await post('/api/organizations', { name: 'Caf\u00e9 Key' })).status, 201);
    const nfd = await post('/api/organizations', { name: '  cafe\u0301   KEY ' });
    assert.equal(nfd.status, 409, JSON.stringify(nfd.body));
    assert.equal(nfd.body.reason, 'organization_exists');
    assert.equal((await post('/api/workspaces', { name: 'Ledger \u00c9', organizationId: orgId })).status, 201);
    const ws = await post('/api/workspaces', { name: 'ledger e\u0301', organizationId: orgId });
    assert.equal(ws.status, 409, JSON.stringify(ws.body));
    assert.equal(ws.body.reason, 'workspace_exists');
    // a row another instance wrote behind this cache hits the unique index, mapped to the same 409
    await db.query(
      `INSERT INTO workspaces (id, organization_id, name, slug, department, name_key, created_at, updated_at) VALUES ($1, $2, $3, $4, '', $5, NOW(), NOW())`,
      [randomUUID(), orgId, 'Behind Key', 'behind-key-slug', 'behind key']
    );
    const race = await post('/api/workspaces', { name: 'BEHIND   key', slug: 'a-different-slug', organizationId: orgId });
    assert.equal(race.status, 409, JSON.stringify(race.body));
    assert.equal(race.body.reason, 'workspace_exists');
    assert.doesNotMatch(JSON.stringify(race.body), /constraint|duplicate key|name_key/i);
    // look-alikes from another script are a different name (out of scope)
    assert.equal((await post('/api/organizations', { name: '\u0410cme Key' })).status, 201);
    assert.equal((await post('/api/organizations', { name: 'Acme Key' })).status, 201);
  });

  it('a row written behind the cache still maps the constraint to 409', async () => {
    // another instance (simulated by SQL) took the slug after this one cached the list
    await db.query(
      `INSERT INTO workspaces (id, organization_id, name, slug, department, created_at, updated_at) VALUES ($1, $2, $3, $4, '', NOW(), NOW())`,
      [randomUUID(), orgId, 'Behind Cache', 'behind-cache-x']
    );
    const r = await post('/api/workspaces', { name: 'Other name', slug: 'behind-cache-x', organizationId: orgId });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'workspace_exists');
    const org = await post('/api/organizations', { name: 'Dup Org PG' }, adminSession);
    assert.equal(org.status, 201, JSON.stringify(org.body));
    const orgAgain = await post('/api/organizations', { name: 'dup org pg' }, adminSession);
    assert.equal(orgAgain.status, 409);
    assert.equal(orgAgain.body.reason, 'organization_exists');
  });

  it('R3: a colliding environment id is 409 env_exists; a non-UUID id is 400', async () => {
    const ws = (await json(`${api.base}/api/environments`, { headers: admin })).body.workspaces[0].id;
    const id = randomUUID();
    assert.equal((await post('/api/environments', { id, name: 'A', workspaceId: ws })).status, 201);
    const dup = await post('/api/environments', { id, name: 'B', workspaceId: ws });
    assert.equal(dup.status, 409, JSON.stringify(dup.body));
    assert.equal(dup.body.reason, 'env_exists');
    const still = await json(`${api.base}/api/environments/${id}`, { headers: admin });
    assert.equal(still.body.environment.name, 'A');
    const bad = await post('/api/environments', { id: 'not-a-uuid', name: 'C', workspaceId: ws });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.field, 'id');
  });
});
