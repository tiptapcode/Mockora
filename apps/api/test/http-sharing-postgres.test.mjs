#!/usr/bin/env node
/**
 * SH-1 / SH-3 in Postgres mode, two API instances sharing one database and
 * one Redis: an invitation created on A is accepted on B exactly once, the
 * stored row holds only the token hash, the share-raised role and its
 * removal apply on both instances at once, and the invite rate limit is
 * shared. Needs MOCKORA_TEST_DATABASE_URL and MOCKORA_TEST_REDIS_URL (npm run
 * test:integration); skipped otherwise, a failure under MOCKORA_REQUIRE_INTEGRATION=1.
 */
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { after, before, it } from 'node:test';
import { TEST_DATABASE_URL, TEST_REDIS_URL, createTestDatabase, json, startApi, testAdminKey } from './helpers.mjs';
import { gatedDescribe } from './gate.mjs';

const KEY = testAdminKey();
const admin = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...extra });
const missing = !TEST_DATABASE_URL || !TEST_REDIS_URL ? 'MOCKORA_TEST_DATABASE_URL / MOCKORA_TEST_REDIS_URL not set (run npm run test:integration)' : false;

function session(sub, role, email) {
  const iat = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ sub, role, email, emailVerified: true, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
  return ['mks', body, createHmac('sha256', KEY).update(body).digest('base64url')].join('.');
}
const tokenOf = (link) => decodeURIComponent(new URL(link).hash.replace(/^#token=/, ''));

gatedDescribe('Postgres mode: invitations across two instances (SH-1 / SH-3)', missing, () => {
  let db;
  let a;
  let b;
  let ws;
  let envId;
  const editor = session(`ed-${randomUUID()}`, 'editor', 'ed@example.com');

  const invite = (base, headers, body) =>
    json(`${base}/api/invitations`, { method: 'POST', headers, body: JSON.stringify({ resourceType: 'environment', resourceId: envId, ...body }) });
  const accept = (base, headers, token) =>
    json(`${base}/api/invitations/accept`, { method: 'POST', headers, body: JSON.stringify({ token }) });
  const addRoute = (base, headers) =>
    json(`${base}/api/environments/${envId}/routes`, {
      method: 'POST',
      headers: { ...headers, 'If-Match': '*' },
      body: JSON.stringify({ method: 'GET', path: `/p-${randomUUID().slice(0, 6)}` })
    });

  before(async () => {
    db = await createTestDatabase('mockora_share');
    const common = {
      DATABASE_URL: db.url,
      REDIS_URL: TEST_REDIS_URL,
      MOCKORA_REDIS_CHANNEL: `mockora:test:share:${Date.now().toString(36)}`,
      MOCKORA_ADMIN_API_KEY: KEY,
      MOCKORA_BIND_HOST: '127.0.0.1',
      MOCKORA_POD_HOST: '127.0.0.1',
      MOCKORA_INVITE_RATE_LIMIT: '4', // per person; each test invites as a different person where it matters
      MOCKORA_PUBLIC_URL: 'https://studio.example.com'
    };
    a = await startApi({ port: 4474, env: { ...common, POD_NAME: 'pod-a' } });
    b = await startApi({ port: 4475, env: { ...common, POD_NAME: 'pod-b' } });
    const list = await json(`${a.base}/api/environments`, { headers: admin });
    assert.equal(list.body.store.mode, 'postgres');
    ws = list.body.workspaces[0].id;
    const env = await json(`${a.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'PG share', workspaceId: ws, hostname: '127.0.0.1' })
    });
    assert.equal(env.status, 201, JSON.stringify(env.body));
    envId = env.body.id;
  });
  after(async () => {
    await a?.stop();
    await b?.stop();
    await db?.drop();
  });

  it('created on A, idempotent on B, only the hash is stored', async () => {
    const r = await invite(a.base, as(editor), { emails: ['one@example.com'], role: 'editor' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const token = tokenOf(r.body.invitations[0].link);
    const again = await invite(b.base, as(editor), { emails: ['one@example.com'], role: 'editor' });
    assert.equal(again.status, 200);
    assert.equal(again.body.invitations[0].invitation.id, r.body.invitations[0].invitation.id);
    const row = await db.query('SELECT token_hash, email, role FROM invitations WHERE id = $1', [r.body.invitations[0].invitation.id]);
    assert.equal(row.rows[0].token_hash, createHash('sha256').update(token).digest('hex'));
    const all = await db.query('SELECT * FROM invitations');
    assert.doesNotMatch(JSON.stringify(all.rows), new RegExp(token.replace(/[-_]/g, '.')));
  });

  it('accepted once across instances: two concurrent accepts, one winner', async () => {
    const r = await invite(a.base, as(editor), { emails: ['race@example.com'], role: 'editor' });
    const token = tokenOf(r.body.invitations[0].link);
    const s1 = session(`r1-${randomUUID()}`, 'viewer', 'race@example.com');
    const s2 = session(`r2-${randomUUID()}`, 'viewer', 'race@example.com');
    const [x, y] = await Promise.all([accept(a.base, as(s1), token), accept(b.base, as(s2), token)]);
    assert.deepEqual([x.status, y.status].sort(), [200, 409]);
    const members = await db.query(`SELECT count(*)::int AS n FROM resource_members WHERE email = 'race@example.com'`);
    assert.equal(members.rows[0].n, 1);
  });

  it('accept on B raises the role on A at once; removal on A drops it on B at once', async () => {
    const sub = `m-${randomUUID()}`;
    const m = session(sub, 'viewer', 'member@example.com');
    assert.equal((await addRoute(a.base, as(m))).status, 403);
    const r = await invite(a.base, as(editor), { emails: ['member@example.com'], role: 'editor' });
    assert.equal((await accept(b.base, as(m), tokenOf(r.body.invitations[0].link))).status, 200);
    assert.equal((await addRoute(a.base, as(m))).status, 201);
    const del = await json(`${a.base}/api/shares/members`, {
      method: 'DELETE',
      headers: admin,
      body: JSON.stringify({ resourceType: 'environment', resourceId: envId, principal: `session:${sub}` })
    });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal((await addRoute(b.base, as(m))).status, 403);
  });

  it('an admin-set role is authoritative: a share never raises it', async () => {
    const sub = `as-${randomUUID()}`;
    const m = session(sub, 'viewer', 'adminset@example.com');
    const r = await invite(a.base, admin, { emails: ['adminset@example.com'], role: 'editor' });
    assert.equal((await accept(a.base, as(m), tokenOf(r.body.invitations[0].link))).status, 200);
    assert.equal((await addRoute(b.base, as(m))).status, 201);
    const put = await json(`${a.base}/api/auth/principals/${encodeURIComponent(`session:${sub}`)}`, { method: 'PUT', headers: admin, body: JSON.stringify({ role: 'viewer' }) });
    assert.equal(put.status, 200);
    assert.equal((await addRoute(b.base, as(m))).status, 403);
  });

  it('revoked on B cannot be accepted on A', async () => {
    const r = await invite(a.base, admin, { emails: ['gone@example.com'] });
    const { invitation, link } = r.body.invitations[0];
    assert.equal((await json(`${b.base}/api/invitations/${invitation.id}`, { method: 'DELETE', headers: admin })).status, 204);
    assert.equal((await accept(a.base, as(session(`g-${randomUUID()}`, 'viewer', 'gone@example.com')), tokenOf(link))).status, 410);
  });

  it('the invite rate limit is shared by both instances (Redis)', async () => {
    const ed = session(`rl-${randomUUID()}`, 'editor', 'rl@example.com');
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      const base = i % 2 ? b.base : a.base;
      statuses.push((await invite(base, as(ed), { emails: [`rl${i}@example.com`] })).status);
    }
    assert.deepEqual(statuses, [201, 201, 201, 201, 429]);
  });
});
