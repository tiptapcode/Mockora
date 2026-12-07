#!/usr/bin/env node
/**
 * Issue 1: short windows, an exact Retry-After, and a separate Studio budget
 * that tokens and automation never share.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const ADMIN = testAdminKey();
const as = (secret, extra = {}) => ({ Authorization: `Bearer ${secret}`, ...extra });
function session(sub, role) {
  const iat = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ sub, role, email: `${sub}@example.com`, emailVerified: true, name: sub, provider: 'oidc', iat, exp: iat + 3600 })).toString('base64url');
  return ['mks', body, createHmac('sha256', ADMIN).update(body).digest('base64url')].join('.');
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('API rate limits (issue 1)', () => {
  let api;
  const url = (p) => `${api.base}${p}`;
  before(async () => {
    api = await startApi({
      port: 4620,
      env: { MOCKORA_ADMIN_API_KEY: ADMIN, RATE_LIMIT_MAX: '5', RATE_LIMIT_WINDOW_MS: '3000', MOCKORA_STUDIO_RATE_LIMIT: '100' }
    });
  });
  after(async () => {
    await api?.stop();
  });

  it('a token over its budget gets 429 with Retry-After equal to the body, within the short window; the Studio is unaffected', async () => {
    await wait(3100); // start from a fresh window
    let over;
    for (let i = 0; i < 8 && !over; i++) {
      const r = await json(url('/api/environments'), { headers: as(ADMIN) });
      if (r.status === 429) over = r;
      else assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    assert.ok(over, 'the token was limited');
    assert.equal(over.body.reason, 'rate_limited');
    const header = Number(over.headers.get('retry-after'));
    assert.equal(header, over.body.retryAfter, 'header and body agree');
    assert.ok(header >= 1 && header <= 3, `wait ${header}s fits the 3 s window`);
    assert.match(over.body.error, new RegExp(`Try again in ${header}s`));

    // the Studio header does not lift a token's limit
    const spoof = await json(url('/api/environments'), { headers: as(ADMIN, { 'X-Mockora-Client': 'studio' }) });
    assert.equal(spoof.status, 429);

    // a signed-in Studio user keeps working while the token waits
    const s = session(`studio-${randomUUID()}`, 'admin');
    for (let i = 0; i < 15; i++) {
      const r = await json(url('/api/environments'), { headers: as(s, { 'X-Mockora-Client': 'studio' }) });
      assert.equal(r.status, 200, `studio call ${i}: ${JSON.stringify(r.body)}`);
    }

    // honouring Retry-After exactly is enough
    await wait(header * 1000 + 50);
    assert.equal((await json(url('/api/environments'), { headers: as(ADMIN) })).status, 200);
  });

  it('health checks are never limited', async () => {
    for (let i = 0; i < 12; i++) assert.notEqual((await json(url('/api/health'))).status, 429);
  });
});
