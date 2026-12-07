import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiKeyStore } from './api-keys.js';
import { envCreateScopes, envUpdateScopes, TokenWriteLimiter } from './token-guard.js';
import { canonicalApiPath, isApiPath } from './route-policy.js';

const env = {
  id: 'e1',
  trafficMode: 'mock',
  folders: [{ id: 'f1' }, { id: 'f2' }],
  routes: [{ id: 'r1' }]
} as any;

const sorted = (a: string[]) => [...a].sort().join(',');

describe('route policy refine: environment writes (M3 / M4)', () => {
  it('PUT environment: traffic fields and removals', () => {
    assert.equal(sorted(envUpdateScopes({ name: 'x' }, env)), '');
    assert.equal(sorted(envUpdateScopes({ trafficMode: 'mock' }, env)), '');
    assert.equal(sorted(envUpdateScopes({ trafficMode: 'record' }, env)), 'traffic');
    assert.equal(sorted(envUpdateScopes({ cassetteTargetBaseUrl: 'https://a' }, env)), 'traffic');
    assert.equal(sorted(envUpdateScopes({ folders: [{ id: 'f2' }, { id: 'f1' }] }, env)), '');
    assert.equal(sorted(envUpdateScopes({ folders: [{ id: 'f1' }] }, env)), 'destructive');
    assert.equal(sorted(envUpdateScopes({ routes: [] }, env)), 'destructive');
  });
  it('POST environment: record / replay needs traffic', () => {
    assert.equal(sorted(envCreateScopes({ trafficMode: 'replay' })), 'traffic');
    assert.equal(sorted(envCreateScopes({ name: 'x' })), '');
  });
});

describe('route policy: path canonicalisation (N1 / N2)', () => {
  const T = [
    '/api/environments',
    '/api/environments/:id',
    '/api/environments/:id/requests',
    '/api/auth/principals/:principal',
    '/api/audit'
  ];
  const canon = (p: string) => canonicalApiPath(p, T);

  it('folds casing, letter escapes, duplicate / trailing slashes, dot segments and ;params', () => {
    for (const raw of [
      '/API/environments',
      '/Api/Environments',
      '/api//environments',
      '//api/environments/',
      '/api/environments;x=1',
      '/api;v=2/environments',
      '/api/./environments/.',
      '/api/%65nvironments',
      '/%41PI/ENVIRONMENTS'
    ]) {
      assert.deepEqual(canon(raw), { path: '/api/environments' }, raw);
      assert.equal(isApiPath(raw), true, raw);
    }
  });

  it('keeps route-parameter bytes as sent', () => {
    assert.deepEqual(canon('/API/ENVIRONMENTS/AbC-1/REQUESTS'), { path: '/api/environments/AbC-1/requests' });
    assert.deepEqual(canon('/api/auth/PRINCIPALS/session%3AAlice'), { path: '/api/auth/principals/session%3AAlice' });
  });

  it('rejects encoded slash, backslash, NUL and dot-dot', () => {
    for (const raw of [
      '/api%2Fenvironments',
      '/api/environments%2fx',
      '/api/environments/a%5Cb',
      '/api/environments/a%00',
      '/api/x/../audit',
      '/api/%2E%2E/audit',
      '/api/environments/%E0%A4%A'
    ]) {
      assert.ok('error' in canon(raw), raw);
    }
  });

  it('only API paths are canonicalised; /m mock paths are left alone', () => {
    assert.equal(isApiPath('/m/env/API/x'), false);
    assert.equal(isApiPath('/apix'), false);
    assert.equal(isApiPath('/m/e/..%2F..%2Fapi/audit'), false);
    assert.equal(isApiPath('/./api/audit'), true);
  });
});

describe('token guard: write limiter (S-7)', () => {
  it('allows 60 writes a minute per token, then asks to wait', () => {
    const l = new TokenWriteLimiter(60, 60_000);
    for (let i = 0; i < 60; i++) assert.equal(l.takeLocal('t', 1000 + i), 0);
    assert.ok(l.takeLocal('t', 2000) > 0);
    assert.equal(l.takeLocal('other', 2000), 0);
    assert.equal(l.takeLocal('t', 61_001), 0);
  });
});

describe('api tokens: role cap (M-T9)', () => {
  it('a token is capped when its creator role drops', async () => {
    const store = new ApiKeyStore();
    await store.notePrincipalRole('session:ann', 'editor');
    const { secret } = await store.create({
      name: 't',
      role: 'editor',
      kind: 'personal',
      scopes: ['read', 'write'],
      workspaceId: 'w1',
      createdBy: 'session:ann',
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    assert.equal((await store.verify(secret))?.role, 'editor');
    await store.notePrincipalRole('session:ann', 'viewer');
    assert.equal((await store.verify(secret))?.role, 'viewer');
  });

  it('expired tokens and personal tokens without a workspace are rejected', async () => {
    const store = new ApiKeyStore();
    const expired = await store.create({
      name: 'e', kind: 'personal', scopes: ['read'], workspaceId: 'w1',
      expiresAt: new Date(Date.now() - 1000).toISOString()
    });
    assert.equal(await store.verify(expired.secret), null);
    const unscoped = await store.create({ name: 'u', kind: 'personal', scopes: ['read'], workspaceId: null });
    assert.equal(await store.verify(unscoped.secret), null);
  });

  it('the desktop token never switches auth enforcement on', async () => {
    const store = new ApiKeyStore();
    const before = store.authRequired();
    const d = await store.create({ name: 'd', kind: 'desktop', role: 'admin', scopes: ['read'] });
    assert.equal(store.authRequired(), before);
    assert.deepEqual((await store.verify(d.secret))?.scopes, ['read']);
  });
});

describe('TokenWriteLimiter shared window (D10)', () => {
  it('uses Redis when given one, keyed per token', async () => {
    const calls: unknown[][] = [];
    const replies = [0, 0, 7];
    const fake = {
      async eval(...args: (string | number)[]) {
        calls.push(args);
        return replies.shift();
      }
    };
    const l = new TokenWriteLimiter(2, 60_000, fake);
    assert.equal(l.shared, true);
    assert.equal(await l.take('tok'), 0);
    assert.equal(await l.take('tok'), 0);
    assert.equal(await l.take('tok'), 7);
    assert.equal(calls[0]?.[2], 'mockora:ratelimit:token:tok');
    assert.equal(calls[0]?.[3], 60_000);
    assert.equal(calls[0]?.[4], 2);
  });

  it('falls back to the per-process window when Redis fails', async () => {
    const fake = {
      async eval(): Promise<unknown> {
        throw new Error('down');
      }
    };
    const l = new TokenWriteLimiter(1, 60_000, fake);
    assert.equal(await l.take('tok'), 0);
    assert.ok((await l.take('tok')) > 0);
  });
});

describe('principals: admin-set role and disable (N5 / N6)', () => {
  it('a login claim seeds the role but never overrides an admin-set one', async () => {
    const store = new ApiKeyStore();
    assert.equal(await store.notePrincipalRole('session:bo', 'editor'), 'editor');
    await store.setPrincipal('session:bo', { role: 'viewer' });
    assert.equal(await store.notePrincipalRole('session:bo', 'editor'), 'viewer');
    assert.equal(await store.notePrincipalRole('session:bo', 'admin'), 'viewer');
    await store.setPrincipal('session:bo', { role: 'admin' });
    assert.equal(await store.notePrincipalRole('session:bo', 'admin'), 'admin');
    // a lower claim caps that request; the admin-set row is not rewritten
    assert.equal(await store.notePrincipalRole('session:bo', 'viewer'), 'viewer');
    assert.equal((await store.principalState('session:bo'))?.role, 'admin');
    assert.equal(await store.notePrincipalRole('session:bo', 'admin'), 'admin');
  });

  it('N5 (round 3): with no admin-set role, a claim seeds once, then can only lower', async () => {
    const store = new ApiKeyStore();
    assert.equal(await store.notePrincipalRole('session:vi', 'viewer'), 'viewer');
    assert.equal(await store.notePrincipalRole('session:vi', 'admin'), 'viewer');
    assert.equal(await store.notePrincipalRole('session:vi', 'editor'), 'viewer');
    assert.equal(await store.notePrincipalRole('session:ed', 'editor'), 'editor');
    assert.equal(await store.notePrincipalRole('session:ed', 'viewer'), 'viewer');
    assert.equal(await store.notePrincipalRole('session:ed', 'editor'), 'viewer');
    // a disable before the first login stores no role: the first claim seeds it
    await store.setPrincipal('session:new', { disabled: true });
    await store.setPrincipal('session:new', { disabled: false });
    assert.equal(await store.notePrincipalRole('session:new', 'editor'), 'editor');
    // raising only through the admin API
    await store.setPrincipal('session:vi', { role: 'editor' });
    assert.equal(await store.notePrincipalRole('session:vi', 'editor'), 'editor');
  });

  it('R3-1: revoke, cascade and disable notify listeners; a role change does not', async () => {
    const store = new ApiKeyStore();
    let n = 0;
    store.onRevoked(() => n++);
    const k = await store.create({ name: 'k', role: 'editor' });
    await store.setPrincipal(`key:${k.key.id}`, { role: 'viewer' });
    assert.equal(n, 0);
    await store.setPrincipal(`key:${k.key.id}`, { disabled: true });
    assert.equal(n, 1);
    await store.revoke(k.key.id);
    assert.equal(n, 2);
  });

  it('disabling a key principal rejects the key itself and revokes its sessions', async () => {
    const store = new ApiKeyStore();
    const k = await store.create({ name: 'k', role: 'editor' });
    assert.ok(await store.verify(k.secret));
    await store.setPrincipal(`key:${k.key.id}`, { disabled: true });
    assert.equal(await store.verify(k.secret), null);
    await store.setPrincipal(`key:${k.key.id}`, { disabled: false });
    assert.ok(await store.verify(k.secret));
    const st = await store.principalState('session:cy');
    assert.equal(st, null);
    await store.setPrincipal('session:cy', { disabled: true });
    const after = await store.principalState('session:cy');
    assert.equal(after?.disabled, true);
    assert.ok((after?.sessionsRevokedAt ?? 0) > 0);
  });
});
