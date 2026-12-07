import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AuthedRequest } from './auth/middleware.js';
import { callerKind, retryAfterSeconds } from './rate-limits.js';

const req = (fields: Partial<AuthedRequest>, headers: Record<string, string> = {}) =>
  ({ ...fields, get: (name: string) => headers[name.toLowerCase()] }) as unknown as AuthedRequest;

describe('issue 1: rate-limit buckets', () => {
  it('a session is always Studio; a token never is', () => {
    assert.equal(callerKind(req({ session: { sub: 'u' } as AuthedRequest['session'] }), true), 'studio');
    assert.equal(callerKind(req({ apiKey: { id: 'k' } as AuthedRequest['apiKey'] }, { 'x-mockora-client': 'studio' }), false), 'token');
  });

  it('the Studio header counts only while sign-in is off', () => {
    assert.equal(callerKind(req({}, { 'x-mockora-client': 'studio' }), false), 'studio');
    assert.equal(callerKind(req({}, { 'x-mockora-client': 'studio' }), true), 'anonymous');
    assert.equal(callerKind(req({}), false), 'anonymous');
  });

  it('Retry-After is the whole seconds left, at least 1', () => {
    const now = 1_000_000;
    assert.equal(retryAfterSeconds(new Date(now + 2100), 10_000, now), 3);
    assert.equal(retryAfterSeconds(new Date(now + 10), 10_000, now), 1);
    assert.equal(retryAfterSeconds(undefined, 10_000, now), 10);
  });
});
