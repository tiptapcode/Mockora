#!/usr/bin/env node
/**
 * Issue 3: organization and workspace lists page with q / limit / cursor,
 * sort by name or recent, and stay backward compatible without them.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { json, postJson, startApi, testAdminKey } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };

describe('paged org and workspace lists (issue 3)', () => {
  let api;
  let org;
  const url = (p) => `${api.base}${p}`;
  const get = (p) => json(url(p), { headers: admin });

  before(async () => {
    api = await startApi({ port: 4621, env: { MOCKORA_ADMIN_API_KEY: ADMIN, RATE_LIMIT_MAX: '100000' } });
    org = (await postJson(url('/api/organizations'), admin, { name: 'Paging Org' })).body.id;
    for (let i = 0; i < 120; i++) {
      const name = `${i % 2 ? 'Orders' : 'Logistics'} ${String(i).padStart(3, '0')}`;
      const r = await postJson(url('/api/workspaces'), admin, { organizationId: org, name, department: 'eng' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
    for (let i = 0; i < 30; i++) {
      await postJson(url('/api/organizations'), admin, { name: `Tenant ${String(i).padStart(2, '0')}` });
    }
  });
  after(async () => {
    await api?.stop();
  });

  it('without paging params the lists are unchanged (full, no cursor fields)', async () => {
    const ws = await get(`/api/workspaces?organizationId=${org}`);
    assert.equal(ws.status, 200);
    assert.equal(ws.body.workspaces.length, 120);
    assert.equal('nextCursor' in ws.body, false);
    const orgs = await get('/api/organizations');
    assert.ok(orgs.body.organizations.length >= 31);
    assert.equal('nextCursor' in orgs.body, false);
  });

  it('pages 120 workspaces by name with the default limit of 50 and no repeats', async () => {
    const seen = [];
    let cursor = '';
    let pages = 0;
    do {
      const r = await get(`/api/workspaces?organizationId=${org}&sort=name${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.limit, 50);
      assert.equal(r.body.total, 120);
      seen.push(...r.body.workspaces.map((w) => w.name));
      cursor = r.body.nextCursor;
      pages++;
    } while (cursor);
    assert.equal(pages, 3);
    assert.equal(new Set(seen).size, 120);
    assert.deepEqual(seen, [...seen].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
    const first = (await get(`/api/workspaces?organizationId=${org}&limit=1`)).body.workspaces[0];
    assert.equal(first.organizationName, 'Paging Org');
    assert.equal(typeof first.environmentCount, 'number');
  });

  it('q searches, sort=recent puts the latest change first, limit caps at 200', async () => {
    const pay = await get(`/api/workspaces?organizationId=${org}&q=orders&limit=200`);
    assert.equal(pay.body.total, 60);
    assert.ok(pay.body.workspaces.every((w) => w.name.startsWith('Orders')));
    const target = pay.body.workspaces[10];
    const env = await postJson(url('/api/environments'), admin, { name: 'Touch', port: 4622, workspaceId: target.id });
    assert.equal(env.status, 201, JSON.stringify(env.body));
    const recent = await get(`/api/workspaces?organizationId=${org}&sort=recent&limit=3`);
    assert.equal(recent.body.workspaces[0].id, target.id);
    assert.equal(recent.body.workspaces[0].environmentCount, 1);
    assert.equal((await get(`/api/workspaces?limit=999`)).body.limit, 200);
  });

  it('orgs page and search too, with workspace counts', async () => {
    const r = await get('/api/organizations?q=tenant&limit=20');
    assert.equal(r.body.total, 30);
    assert.equal(r.body.organizations.length, 20);
    assert.ok(r.body.nextCursor);
    const next = await get(`/api/organizations?q=tenant&limit=20&cursor=${encodeURIComponent(r.body.nextCursor)}`);
    assert.equal(next.body.organizations.length, 10);
    assert.equal(next.body.nextCursor, null);
    const mine = await get('/api/organizations?q=paging');
    assert.equal(mine.body.organizations[0].workspaceCount, 120);
  });

  it('bad paging input is a 400 with the field, never a 500', async () => {
    for (const [query, field, reason] of [
      ['limit=0', 'limit', 'validation_failed'],
      ['limit=ten', 'limit', 'validation_failed'],
      ['sort=size', 'sort', 'validation_failed'],
      ['cursor=garbage', 'cursor', 'invalid_cursor']
    ]) {
      const r = await get(`/api/workspaces?${query}`);
      assert.equal(r.status, 400, query);
      assert.equal(r.body.field, field, query);
      assert.equal(r.body.reason, reason, query);
    }
    const c = (await get('/api/organizations?q=tenant&limit=5')).body.nextCursor;
    const other = await get(`/api/organizations?q=paging&cursor=${encodeURIComponent(c)}`);
    assert.equal(other.status, 400);
    assert.equal(other.body.reason, 'invalid_cursor');
  });
});
