import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeEmail } from './sharing.js';

describe('normalizeEmail (M1)', () => {
  it('trims and lowercases ASCII only', () => {
    assert.equal(normalizeEmail('  Kate@QA.Test '), 'kate@qa.test');
  });

  it('refuses addresses that change under NFKC (look-alikes)', () => {
    for (const s of ['\u212Aate@qa.test', 'ｋate@qa.test', 'kate@ｑa.test', 'ﬁle@qa.test']) {
      assert.equal(normalizeEmail(s), null, JSON.stringify(s));
    }
  });

  it('refuses invisible and control characters', () => {
    for (const s of ['ka\u200Bte@qa.test', 'kate@qa.test\u202E', 'ka\u0000te@qa.test']) {
      assert.equal(normalizeEmail(s), null, JSON.stringify(s));
    }
  });

  it('does not fold non-ASCII letters (İ stays distinct from i)', () => {
    const r = normalizeEmail('\u0130nfo@qa.test');
    assert.notEqual(r, 'info@qa.test');
  });
});
