import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clearPendingInvite,
  isFinalInviteError,
  isInviteToken,
  PENDING_INVITE_KEY,
  readPendingInvite,
  savePendingInvite,
  tokenFromHash
} from './invite-token';

// built at runtime so no token-shaped literal sits in the repo
const sample = ['mki', 'A'.repeat(43)].join('_');

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m
  };
}

describe('invite token in the URL fragment (SH-1)', () => {
  it('reads #token= and rejects anything else', () => {
    assert.equal(tokenFromHash(`#token=${sample}`), sample);
    assert.equal(tokenFromHash(''), null);
    assert.equal(tokenFromHash('#token=nope'), null);
    assert.equal(tokenFromHash(`#token=${sample}<script>`), null);
    assert.equal(isInviteToken(null), false);
  });

  it('keeps a pending token across the sign-in round trip, then clears it', () => {
    const s = memoryStorage();
    assert.equal(readPendingInvite(s), null);
    savePendingInvite(s, sample);
    assert.equal(s.m.get(PENDING_INVITE_KEY), sample);
    assert.equal(readPendingInvite(s), sample);
    clearPendingInvite(s);
    assert.equal(readPendingInvite(s), null);
    s.setItem(PENDING_INVITE_KEY, 'garbage');
    assert.equal(readPendingInvite(s), null);
    assert.equal(readPendingInvite(null), null);
  });
});

describe('U4: final accept errors drop the stored token', () => {
  it('every refusal is final; sign-in, rate limit and server errors are not', () => {
    for (const r of ['email_mismatch', 'invitation_revoked', 'invitation_expired', 'invitation_invalid', 'invitation_used', 'email_unverified', 'inviter_inactive']) {
      assert.equal(isFinalInviteError(r, 403), true, r);
    }
    assert.equal(isFinalInviteError('sign_in_required', 401), false);
    assert.equal(isFinalInviteError(null, 404), true);
    assert.equal(isFinalInviteError(null, 429), false);
    assert.equal(isFinalInviteError(null, 500), false);
    assert.equal(isFinalInviteError(null), false);
  });
});
