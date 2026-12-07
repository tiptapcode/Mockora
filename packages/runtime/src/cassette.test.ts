import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  normalizeCassette,
  normalizeRequestPath,
  validateCassetteDocument,
  type CassetteInteraction
} from '@mockora/shared';
import {
  applyReplayMatch,
  captureRequestHeaders,
  CassetteSession,
  EMPTY_BODY_HASH,
  encodeBody,
  hashBody,
  matchInteraction,
  redactResponseHeaders
} from './cassette.js';

function entry(sequence: number, method: string, path: string, bodyHash = EMPTY_BODY_HASH): CassetteInteraction {
  return {
    id: `txn_${sequence}`,
    sequence,
    state_required: '',
    state_next: '',
    recordedAt: new Date().toISOString(),
    request: { method, path, headers: {}, body_hash: bodyHash },
    response: { status: 200, headers: {}, body: String(sequence), bodyEncoding: 'utf8' }
  };
}

describe('cassette hashing (H-1..H-7)', () => {
  it('X14: JSON key order does not change the hash', () => {
    const a = hashBody(Buffer.from('{"a":1,"b":{"c":2,"d":[1,2]}}'), 'application/json');
    const b = hashBody(Buffer.from('{ "b": {"d":[1,2], "c":2}, "a":1 }'), 'application/json; charset=utf-8');
    assert.equal(a, b);
  });

  it('H-1: big integers are hashed from raw bytes (no precision loss)', () => {
    const a = hashBody(Buffer.from('{"id":12345678901234567890}'), 'application/json');
    const b = hashBody(Buffer.from('{"id":12345678901234567891}'), 'application/json');
    assert.notEqual(a, b);
  });

  it('H-2 / X5: form pairs are order-insensitive; multipart ignores the boundary', () => {
    assert.equal(
      hashBody(Buffer.from('b=2&a=1'), 'application/x-www-form-urlencoded'),
      hashBody(Buffer.from('a=1&b=2'), 'application/x-www-form-urlencoded')
    );
    const mp = (boundary: string) =>
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="f"; filename="x.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n` +
          `--${boundary}--\r\n`
      );
    assert.equal(
      hashBody(mp('AAA111'), 'multipart/form-data; boundary=AAA111'),
      hashBody(mp('ZZZ999'), 'multipart/form-data; boundary=ZZZ999')
    );
  });

  it('H-5: empty body has a fixed hash that a non-empty body never produces', () => {
    assert.equal(hashBody(undefined, undefined), EMPTY_BODY_HASH);
    assert.equal(hashBody(Buffer.alloc(0), 'application/json'), EMPTY_BODY_HASH);
    for (const b of ['', ' ', '{}', '0', 'empty']) {
      if (!b) continue;
      assert.notEqual(hashBody(Buffer.from(b), 'text/plain'), EMPTY_BODY_HASH);
    }
  });

  it('H-7 seam: a key turns the hash into an HMAC', () => {
    const plain = hashBody(Buffer.from('x'), 'text/plain');
    const keyed = hashBody(Buffer.from('x'), 'text/plain', 'org-key');
    assert.match(plain, /^sha256:/);
    assert.match(keyed, /^hmac-sha256:/);
  });
});

describe('redaction (SEC-3)', () => {
  it('X44: token/api_key/access_token are redacted before hashing and storage', () => {
    const p = normalizeRequestPath('/v1/x?z=1&token=abc&api_key=k&access_token=t&a=2');
    assert.equal(p, '/v1/x?a=2&access_token=%5BREDACTED%5D&api_key=%5BREDACTED%5D&token=%5BREDACTED%5D&z=1');
    assert.equal(normalizeRequestPath('/v1/x?token=other&a=2&z=1&api_key=q&access_token=r'), p);
  });

  it('X20: Authorization, Cookie and Set-Cookie are redacted', () => {
    const req = captureRequestHeaders({
      authorization: 'Bearer secret',
      cookie: 'sid=1',
      'x-api-key': 'k',
      'content-type': 'application/json',
      'x-internal-secret': 'not-captured'
    });
    assert.equal(req.authorization, '[REDACTED]');
    assert.equal(req.cookie, '[REDACTED]');
    assert.equal(req['x-api-key'], '[REDACTED]');
    assert.equal(req['content-type'], 'application/json');
    assert.equal(req['x-internal-secret'], undefined);
    const res = redactResponseHeaders({ 'set-cookie': ['a=1', 'b=2'], 'content-type': ['text/plain'] });
    assert.deepEqual(res['set-cookie'], ['[REDACTED]', '[REDACTED]']);
    assert.deepEqual(res['content-type'], ['text/plain']);
  });
});

describe('matching (A3)', () => {
  const doc = normalizeCassette({
    interactions: [
      entry(1, 'GET', '/a'),
      entry(2, 'POST', '/b', 'sha256:b'),
      entry(4, 'GET', '/a'),
      entry(5, 'GET', '/c')
    ]
  });

  it('X12: occurrence mode serves out-of-order calls', () => {
    const s = new CassetteSession();
    for (const [m, p, h, seq] of [
      ['GET', '/c', EMPTY_BODY_HASH, 5],
      ['GET', '/a', EMPTY_BODY_HASH, 1],
      ['POST', '/b', 'sha256:b', 2],
      ['GET', '/a', EMPTY_BODY_HASH, 4]
    ] as const) {
      const r = matchInteraction(doc, s, { method: m, path: p, bodyHash: h });
      assert.ok(r.ok);
      assert.equal(r.interaction.sequence, seq);
      applyReplayMatch(s, r.interaction);
    }
  });

  it('X13: an extra unrecorded request misses; later calls still hit', () => {
    const s = new CassetteSession();
    let r = matchInteraction(doc, s, { method: 'GET', path: '/favicon.ico', bodyHash: EMPTY_BODY_HASH });
    assert.deepEqual(r.ok ? null : r.failedChecks, ['path']);
    r = matchInteraction(doc, s, { method: 'GET', path: '/a', bodyHash: EMPTY_BODY_HASH });
    assert.ok(r.ok);
  });

  it('X36: exhausted occurrences are a miss, never a repeat', () => {
    const s = new CassetteSession();
    for (let n = 0; n < 2; n++) {
      const r = matchInteraction(doc, s, { method: 'GET', path: '/a', bodyHash: EMPTY_BODY_HASH });
      assert.ok(r.ok);
      applyReplayMatch(s, r.interaction);
    }
    const r = matchInteraction(doc, s, { method: 'GET', path: '/a', bodyHash: EMPTY_BODY_HASH });
    assert.deepEqual(r.ok ? null : r.failedChecks, ['occurrences_exhausted']);
  });

  it('reports method and body_hash mismatches', () => {
    const s = new CassetteSession();
    let r = matchInteraction(doc, s, { method: 'DELETE', path: '/a', bodyHash: EMPTY_BODY_HASH });
    assert.deepEqual(r.ok ? null : r.failedChecks, ['method']);
    r = matchInteraction(doc, s, { method: 'POST', path: '/b', bodyHash: 'sha256:other' });
    assert.deepEqual(r.ok ? null : r.failedChecks, ['body_hash']);
  });

  it('strict mode (opt-in) follows the sequence chain, gaps allowed', () => {
    const s = new CassetteSession();
    let r = matchInteraction(doc, s, { method: 'GET', path: '/c', bodyHash: EMPTY_BODY_HASH }, 'strict');
    assert.deepEqual(r.ok ? null : r.failedChecks, ['state_required']);
    for (const [m, p, h] of [
      ['GET', '/a', EMPTY_BODY_HASH],
      ['POST', '/b', 'sha256:b'],
      ['GET', '/a', EMPTY_BODY_HASH],
      ['GET', '/c', EMPTY_BODY_HASH]
    ] as const) {
      r = matchInteraction(doc, s, { method: m, path: p, bodyHash: h }, 'strict');
      assert.ok(r.ok, `${m} ${p}`);
      applyReplayMatch(s, r.interaction);
    }
  });

  it('session reset mints a new epoch and clears state', () => {
    const s = new CassetteSession();
    const before = s.epoch;
    s.used.add(1);
    s.reset();
    assert.notEqual(s.epoch, before);
    assert.equal(s.used.size, 0);
    assert.equal(s.currentState, 'INITIAL');
  });
});

describe('cassette document', () => {
  it('RF-1 / P-3: utf8 for text, base64 for binary or NUL bytes', () => {
    assert.equal(encodeBody(Buffer.from('héllo')).bodyEncoding, 'utf8');
    assert.equal(encodeBody(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00])).bodyEncoding, 'base64');
    assert.equal(encodeBody(Buffer.from('a\u0000b')).bodyEncoding, 'base64');
  });

  it('X22 / P-7: malformed uploads are 400, oversize are 413', () => {
    assert.equal(validateCassetteDocument([]).ok, false);
    const bad = validateCassetteDocument({ interactions: [{ sequence: 1 }] });
    assert.equal(bad.ok ? 0 : bad.status, 400);
    const dup = validateCassetteDocument({ interactions: [entry(1, 'GET', '/a'), entry(1, 'GET', '/b')] });
    assert.equal(dup.ok ? 0 : dup.status, 400);
    const big = validateCassetteDocument(
      { interactions: [entry(1, 'GET', '/a'), entry(2, 'GET', '/b')] },
      { maxEntries: 1, maxBodyBytes: 10, maxCassetteBytes: 1000 }
    );
    assert.equal(big.ok ? 0 : big.status, 413);
    const ok = validateCassetteDocument({ version: 1, interactions: [entry(3, 'GET', '/a')] });
    assert.ok(ok.ok);
  });
});
