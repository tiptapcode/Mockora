import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JOURNAL_LIMITS } from '@mockora/shared';
import { journalLimitsFromEnv } from './journal-limits.js';

describe('journalLimitsFromEnv (CV-7, RB-4)', () => {
  it('defaults to the 64 MB / 10,000 entry / 24 h caps', () => {
    assert.deepEqual(journalLimitsFromEnv({}), { ...JOURNAL_LIMITS });
    assert.deepEqual(journalLimitsFromEnv({ MOCKORA_JOURNAL_MAX_BYTES: 'nope' }), { ...JOURNAL_LIMITS });
  });

  it('MOCKORA_JOURNAL_MAX_BYTES replaces maxBytes, never below 1 MiB', () => {
    assert.equal(journalLimitsFromEnv({ MOCKORA_JOURNAL_MAX_BYTES: String(8 * 1024 * 1024) }).maxBytes, 8 * 1024 * 1024);
    assert.equal(journalLimitsFromEnv({ MOCKORA_JOURNAL_MAX_BYTES: '10' }).maxBytes, 1024 * 1024);
    assert.equal(journalLimitsFromEnv({ MOCKORA_JOURNAL_MAX_BYTES: '10' }).maxEntries, JOURNAL_LIMITS.maxEntries);
  });
});
