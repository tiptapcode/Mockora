import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  type JournalEntry
} from '@mockora/shared';
import { JournalEpochChangedError, RequestJournal, VerifyInputError, type JournalCapture } from './journal.js';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

// generated per run: no credential-shaped literals in the repo
const FAKE_BEARER = `tok_${randomBytes(12).toString('hex')}`;

const cap = (partial: Partial<JournalCapture> = {}): JournalCapture => ({
  method: 'POST',
  originalUrl: '/v1/orders',
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ amount: 50000 })),
  matchedBy: 'route',
  idempotentReplay: false,
  status: 200,
  ...partial
});

describe('§14.1 request journal + verify (unit)', () => {
  it('V1 / V2: exactly 1 passes once, fails twice with actualCount 2 and both matches', () => {
    const j = new RequestJournal();
    j.append(cap());
    assert.equal(j.verify({ method: 'POST', path: '/v1/orders', count: { exactly: 1 } }).ok, true);
    j.append(cap());
    const r = j.verify({ method: 'POST', path: '/v1/orders', count: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.actualCount, 2);
    assert.equal(r.matches.length, 2);
  });

  it('CV-2: a failed verify returns near-misses ranked by matched fields', () => {
    const j = new RequestJournal();
    j.append(cap({ method: 'GET', originalUrl: '/other' }));
    j.append(cap({ method: 'POST', originalUrl: '/v1/orders' }));
    j.append(cap({ method: 'PUT', originalUrl: '/v1/order' }));
    const r = j.verify({ method: 'POST', path: '/v1/order', count: { atLeast: 1 } });
    assert.equal(r.ok, false);
    assert.equal(r.nearMisses.length, 2, 'entries matching nothing are not near-misses');
    assert.deepEqual(r.nearMisses.map((n) => n.failedFields.join()).sort(), ['method', 'path']);
    assert.ok(r.nearMisses.every((n) => n.matchedFields === 1));
  });

  it('V3: JSONPath body matcher ($.amount == 50000) matches only the right body', () => {
    const j = new RequestJournal();
    j.append(cap());
    j.append(cap({ body: Buffer.from('{"amount":1}') }));
    const r = j.verify({ body: { jsonPath: '$.amount == 50000' }, count: { exactly: 1 } });
    assert.equal(r.ok, true);
    assert.equal(r.matches[0]!.body, '{"amount":50000}');
    assert.equal(j.verify({ body: { jsonPath: '$.amount', jsonPathEquals: 1 }, count: 1 }).ok, true);
    assert.equal(j.verify({ body: { jsonPath: '$.missing' }, count: 0 }).ok, true);
  });

  it('V5: journal reset leaves count 0', () => {
    const j = new RequestJournal();
    j.append(cap());
    j.reset();
    assert.equal(j.verify({ path: '/v1/orders', count: 0 }).ok, true);
    assert.equal(j.size, 0);
  });

  it('V6: Authorization, Cookie and token query params are redacted before storage', () => {
    const j = new RequestJournal({ redaction: { headers: ['x-secret'] } });
    const e = j.append(
      cap({
        originalUrl: '/v1/orders?token=abc&api_key=k1&access_token=t2&keep=1',
        headers: { authorization: `Bearer ${FAKE_BEARER}`, cookie: 'sid=1', 'x-secret': 's', 'x-mockora-env-token': 'e' }
      })
    );
    assert.equal(e.headers.authorization, '[REDACTED]');
    assert.equal(e.headers.cookie, '[REDACTED]');
    assert.equal(e.headers['x-secret'], '[REDACTED]');
    assert.equal(e.headers['x-mockora-env-token'], '[REDACTED]');
    assert.equal(e.query.token, '[REDACTED]');
    assert.equal(e.query.api_key, '[REDACTED]');
    assert.equal(e.query.access_token, '[REDACTED]');
    assert.equal(e.query.keep, '1');
    assert.ok(!JSON.stringify(e).includes(FAKE_BEARER));
    assert.ok(!JSON.stringify(e).includes('abc'));
  });

  it('V8: past 10,000 entries the oldest are dropped and the ring never grows', () => {
    const j = new RequestJournal();
    for (let i = 0; i < 10_050; i += 1) j.append(cap({ originalUrl: `/n/${i}`, body: undefined }));
    assert.equal(j.size, 10_000);
    assert.equal(j.all()[0]!.path, '/n/50');
  });

  it('V8b: large bodies hit the byte cap before the entry cap', () => {
    const j = new RequestJournal({ limits: { maxBytes: 1024 * 1024 } });
    const body = Buffer.alloc(60 * 1024, 'a');
    for (let i = 0; i < 40; i += 1) j.append(cap({ originalUrl: `/b/${i}`, body }));
    assert.ok(j.size < 40 && j.size >= 15, `size ${j.size}`);
    assert.ok(j.byteSize <= 1024 * 1024);
    assert.equal(j.all().at(-1)!.path, '/b/39');
  });

  it('CV-7: entries older than 24 h are dropped', () => {
    const j = new RequestJournal();
    const now = Date.now();
    j.append(cap(), now - 25 * 3600_000);
    j.append(cap(), now);
    assert.equal(j.size, 1);
  });

  it('V9: equals on a truncated body compares the full-body hash', () => {
    const j = new RequestJournal({ limits: { maxBodyBytes: 16 } });
    const full = JSON.stringify({ amount: 50000, memo: 'x'.repeat(100) });
    const e = j.append(cap({ body: Buffer.from(full) }));
    assert.equal(e.bodyTruncated, true);
    assert.equal(e.body.length, 16);
    assert.equal(e.bodySha256, createHash('sha256').update(full).digest('hex'));
    assert.equal(j.verify({ body: { equals: full }, count: 1 }).ok, true);
    assert.equal(j.verify({ body: { equals: JSON.parse(full) }, count: 1 }).ok, true);
    assert.equal(j.verify({ body: { equals: full + ' ' }, count: 0 }).ok, true);
  });

  it('V10: contains beyond the truncation point is indeterminate, not a match or a miss', () => {
    const j = new RequestJournal({ limits: { maxBodyBytes: 16 } });
    j.append(cap({ body: Buffer.from('{"head":1,"tail":"needle-at-the-end"}') }));
    const r = j.verify({ body: { contains: 'needle' }, count: { exactly: 0 } });
    assert.equal(r.indeterminateCount, 1);
    assert.equal(r.actualCount, 0);
    assert.equal(r.ok, false, 'exactly 0 cannot be proven');
    assert.equal(j.verify({ body: { contains: '"head"' }, count: 1 }).ok, true, 'inside the kept bytes');
    const jp = j.verify({ body: { jsonPath: '$.tail' }, count: { atMost: 5 } });
    assert.equal(jp.indeterminateCount, 1);
    assert.equal(jp.ok, true, 'atMost 5 holds either way');
  });

  it('V13: a catastrophic regex runs in linear time; over-long patterns are rejected', () => {
    const j = new RequestJournal();
    j.append(cap({ originalUrl: `/${'a'.repeat(5000)}b` }));
    const t = Date.now();
    const r = j.verify({ pathRegex: '^/(a+)+$', count: 0 });
    assert.ok(Date.now() - t < 500, 'no CPU stall');
    assert.equal(r.ok, true);
    assert.throws(() => j.verify({ pathRegex: 'a'.repeat(600) }), VerifyInputError);
    assert.throws(() => j.verify({ pathRegex: '(a)\\1' }), VerifyInputError, 'backreferences are not RE2');
  });

  it('V14: JSONPath filter / script expressions are never evaluated', () => {
    const j = new RequestJournal();
    j.append(cap());
    for (const path of ["$[?(@.constructor.constructor('return process')().exit(1))]", '$..[?(@.amount>1)]', '$.a(@)']) {
      assert.throws(() => j.verify({ body: { jsonPath: path } }), VerifyInputError, path);
    }
  });

  it('V15: filter by matchedBy and idempotentReplay', () => {
    const j = new RequestJournal();
    j.append(cap({ matchedBy: 'cassette' }));
    j.append(cap({ matchedBy: 'cassette', idempotentReplay: true }));
    j.append(cap({ matchedBy: 'miss', status: 404 }));
    j.append(cap({ matchedBy: 'proxy' }));
    assert.equal(j.verify({ matchedBy: 'cassette', count: 2 }).ok, true);
    assert.equal(j.verify({ idempotentReplay: true, count: 1 }).ok, true);
    assert.equal(j.list({ unmatched: true }).length, 1);
  });

  it('CV-10: bad inputs are 400s (time window, count, allowRestored)', () => {
    const j = new RequestJournal();
    assert.throws(() => j.verify({ since: 'yesterday' }), VerifyInputError);
    assert.throws(() => j.verify({ since: 2000, until: 1000 }), VerifyInputError);
    assert.throws(() => j.verify({ count: { exactly: 1, atLeast: 1 } }), VerifyInputError);
    assert.throws(() => j.verify({ count: { exactly: 1 }, allowRestored: true }), VerifyInputError);
    // B3 counterpart: inside one epoch atMost + allowRestored is a plain 400, not a 409
    assert.throws(() => j.verify({ count: { atMost: 5 }, allowRestored: true }), (e: unknown) =>
      e instanceof VerifyInputError && !(e instanceof JournalEpochChangedError));
    assert.throws(() => j.verify({ body: { equals: 'a', contains: 'a' } }), VerifyInputError);
  });

  it('V11 / RB-7: an old epoch or a window crossing the owner change is 409 journal_epoch_changed', () => {
    const old = new RequestJournal();
    old.append(cap());
    const entries: JournalEntry[] = old.all().map((e) => ({ ...e }));
    const fresh = new RequestJournal();
    fresh.markPriorEpoch();
    fresh.restore(entries);
    // B1: exactly after a restart -> 409
    assert.throws(() => fresh.verify({ path: '/v1/orders', count: { exactly: 1 } }), JournalEpochChangedError);
    // V11: passing the old epoch -> 409
    assert.throws(() => fresh.verify({ path: '/v1/orders', count: 0, since: Date.now() + 1, epoch: old.epoch }), (e: unknown) =>
      e instanceof JournalEpochChangedError && e.code === 'journal_epoch_changed' && e.status === 409);
    // B3: atMost across a restart is 409 even with allowRestored (no override)
    assert.throws(() => fresh.verify({ count: { atMost: 5 }, allowRestored: true }), (e: unknown) =>
      e instanceof JournalEpochChangedError && e.status === 409);
    // B2: atLeast with allowRestored passes, marked restored
    const b2 = fresh.verify({ path: '/v1/orders', count: { atLeast: 1 }, allowRestored: true });
    assert.equal(b2.ok, true);
    assert.equal(b2.source, 'restored');
    // RB-7: a window entirely inside the new epoch is answered normally
    fresh.append(cap());
    const inside = fresh.verify({ path: '/v1/orders', count: 1, since: fresh.epochStartedAt });
    assert.equal(inside.ok, true);
    assert.equal(inside.source, 'live');
    // RB-8 / B12: restored entries keep their epoch and are flagged
    const restored = fresh.list().filter((e) => e.restored);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]!.epoch, old.epoch);
    // CV-4: a journal reset forgets the old epoch, so unscoped verifies work again
    fresh.reset();
    assert.equal(fresh.verify({ path: '/v1/orders', count: 0 }).ok, true);
  });
});

describe('Q7: secret headers are verifiable by HMAC, never stored', () => {
  const KEY = randomBytes(32).toString('hex');
  const SECRET = `Bearer ${FAKE_BEARER}`;

  it('verify matches a redacted header by equality on its HMAC (per-org key)', () => {
    const j = new RequestJournal({ secretKey: KEY });
    const e = j.append(cap({ headers: { authorization: SECRET, 'x-api-key': FAKE_BEARER } }));
    assert.equal(e.headers.authorization, '[REDACTED]');
    assert.ok(e.secretHeaderHmacs?.authorization);
    assert.ok(!JSON.stringify(e).includes(FAKE_BEARER));
    assert.equal(j.verify({ headers: { Authorization: SECRET }, count: 1 }).ok, true);
    assert.equal(j.verify({ headers: { 'x-api-key': FAKE_BEARER }, count: 1 }).ok, true);
    const wrong = j.verify({ method: 'POST', headers: { authorization: `${SECRET}x` }, count: 1 });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.actualCount, 0);
    assert.deepEqual(wrong.nearMisses[0]?.failedFields, ['headers.authorization']);
    assert.ok(!JSON.stringify(wrong).includes(FAKE_BEARER));
  });

  it('R3-2: a literal [REDACTED] matcher is rejected (any case); presence-only matchers work', () => {
    const j = new RequestJournal({ secretKey: KEY });
    j.append(cap({ headers: { authorization: SECRET } }));
    for (const lit of ['[REDACTED]', '[redacted]', ' [Redacted] ']) {
      assert.throws(
        () => j.verify({ headers: { authorization: lit }, count: 1 }),
        (e: unknown) => e instanceof VerifyInputError && e.reason === 'redacted_literal_not_allowed'
      );
      assert.throws(() => j.verify({ query: { token: lit } }), VerifyInputError);
    }
    assert.equal(j.verify({ headers: { authorization: true }, count: 1 }).ok, true);
    assert.equal(j.verify({ headers: { cookie: false }, count: 1 }).ok, true);
    assert.equal(j.verify({ headers: { cookie: true }, count: 1 }).ok, false);
    assert.equal(j.verify({ headers: { authorization: false }, count: 1 }).ok, false);
  });

  it('the HMAC depends on the org key and the header name', () => {
    const a = new RequestJournal({ secretKey: KEY });
    const b = new RequestJournal({ secretKey: randomBytes(32).toString('hex') });
    assert.notEqual(a.secretHeaderHmac('authorization', SECRET), b.secretHeaderHmac('authorization', SECRET));
    assert.notEqual(a.secretHeaderHmac('authorization', SECRET), a.secretHeaderHmac('cookie', SECRET));
    assert.equal(a.secretHeaderHmac('Authorization', SECRET), a.secretHeaderHmac('authorization', SECRET));
  });

  it('without a key (standalone runtime) a secret header cannot be matched', () => {
    const j = new RequestJournal();
    const e = j.append(cap({ headers: { authorization: SECRET } }));
    assert.equal(e.secretHeaderHmacs, undefined);
    assert.equal(j.verify({ headers: { authorization: SECRET }, count: 1 }).actualCount, 0);
  });

  it('through the mock server: verify matches; listRequests / verify never return the HMACs', async () => {
    const port = await freePort();
    const env = createDefaultEnvironment({
      id: 'env-q7',
      port,
      hostname: '127.0.0.1',
      routes: [createDefaultRoute({ method: 'GET', path: '/me', responses: [createDefaultResponse({ body: '{}' })] })]
    });
    const server = new MockServer(env, { hashKey: KEY });
    await server.start();
    try {
      await (await fetch(`http://127.0.0.1:${port}/me`, { headers: { authorization: SECRET } })).arrayBuffer();
      const v = await server.verify({ method: 'GET', path: '/me', headers: { authorization: SECRET }, count: 1 });
      assert.equal(v.ok, true);
      assert.equal(v.matches[0]!.headers.authorization, '[REDACTED]');
      assert.equal('secretHeaderHmacs' in v.matches[0]!, false);
      assert.equal((await server.verify({ path: '/me', headers: { authorization: 'Bearer other' }, count: 1 })).actualCount, 0);
      const listed = (await server.listRequests()).requests;
      assert.equal(listed.length, 1);
      assert.equal('secretHeaderHmacs' in listed[0]!, false);
      assert.ok(!JSON.stringify(listed).includes(FAKE_BEARER));
    } finally {
      await server.stop();
    }
  });
});

describe('§14.1 journal through the mock server', () => {
  it('CV-9 / V4 / V15: route, cassette miss and unmatched requests are journaled with matchedBy', async () => {
    const port = await freePort();
    const env = createDefaultEnvironment({
      id: 'env-journal-mock',
      port: port,
      hostname: '127.0.0.1',
      routes: [createDefaultRoute({ method: 'POST', path: '/v1/orders', responses: [createDefaultResponse({ body: '{"ok":true}' })] })]
    });
    const server = new MockServer(env);
    await server.start();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/orders?token=secret`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer abc' },
        body: JSON.stringify({ amount: 50000 })
      });
      assert.equal(r.status, 200);
      // CV-8: the entry is there by the time the response is
      const v = await server.verify({ method: 'POST', path: '/v1/orders', count: 1, body: { jsonPath: '$.amount == 50000' } });
      assert.equal(v.ok, true);
      assert.equal(v.matches[0]!.matchedBy, 'route');
      assert.equal(v.matches[0]!.matchedRouteId, env.routes[0]!.id);
      assert.equal(v.matches[0]!.headers.authorization, '[REDACTED]');
      assert.equal(v.matches[0]!.query.token, '[REDACTED]');
      await (await fetch(`http://127.0.0.1:${port}/nope`)).arrayBuffer();
      const unmatched = (await server.listRequests({ unmatched: true })).requests;
      assert.equal(unmatched.length, 1);
      assert.equal(unmatched[0]!.path, '/nope');
      assert.equal(unmatched[0]!.status, 404);

      // replay: a cassette miss is unmatched too
      await server.apply({ ...env, trafficMode: 'replay' });
      await (await fetch(`http://127.0.0.1:${port}/not-recorded`)).arrayBuffer();
      const misses = (await server.listRequests({ unmatched: true })).requests.map((e) => e.path);
      assert.deepEqual(misses, ['/nope', '/not-recorded']);
      // V17 / CV-11: a journal reset leaves scenario state alone (and vice versa)
      await server.resetScenarios();
      assert.equal((await server.listRequests()).total, 3);
      await server.resetJournal();
      assert.equal((await server.listRequests()).total, 0);
    } finally {
      await server.stop();
    }
  });
});
