/** M4 / M-T13 / S-4 unit checks for redaction and previews. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

/** Fake secret-shaped values, generated per run (no literals in git). */
const r = () => randomBytes(6).toString('hex');
import { describe, it } from 'node:test';
import { fromApiResponse } from '../src/errors.js';
import { containsRedacted, preview, redactDefinition, redactHeaders, redactPath, redactUrl, scrubText } from '@mockora/shared';

describe('redaction', () => {
  it('headers: Authorization, Cookie, Set-Cookie and token-like names', () => {
    assert.deepEqual(
      redactHeaders({ Authorization: `Bearer ${r()}`, cookie: r(), 'Set-Cookie': [r()], 'X-Api-Key': r(), 'x-mockora-env-token': `mke_${r()}`, 'X-Session-Token': r(), 'content-type': 'json', 'x-mockora-session': 'ep' }),
      { Authorization: '[redacted]', cookie: '[redacted]', 'Set-Cookie': '[redacted]', 'X-Api-Key': '[redacted]', 'x-mockora-env-token': '[redacted]', 'X-Session-Token': '[redacted]', 'content-type': 'json', 'x-mockora-session': 'ep' }
    );
  });

  it('query params and URLs', () => {
    assert.equal(redactPath(`/a?token=${r()}&page=2&API_KEY=${r()}&sig=${r()}`), '/a?token=[redacted]&page=2&API_KEY=[redacted]&sig=[redacted]');
    assert.equal(redactPath('/plain'), '/plain');
    assert.equal(redactUrl(`https://${r()}:${r()}@h.example.com/x?access_token=${r()}&q=2`), 'https://%5Bredacted%5D@h.example.com/x?access_token=%5Bredacted%5D&q=2');
  });

  it('inline secrets in text bodies', () => {
    const [pw, bearer, key] = [randomBytes(6).toString('hex'), randomBytes(8).toString('hex'), `mkt_${randomBytes(8).toString('hex')}`];
    const s = scrubText(JSON.stringify({ password: pw, note: `Authorization: Bearer ${bearer}`, key }));
    assert.equal(s.includes(pw) || s.includes(bearer) || s.includes(key), false);
  });

  it('S-4: previews cap at 2 KB and mark truncation', () => {
    const p = preview('é'.repeat(3000))!;
    assert.equal(p.truncated, true);
    assert.ok(Buffer.byteLength(p.preview) <= 2048);
    assert.equal(p.bytes, 6000);
    assert.equal(preview(''), null);
    assert.deepEqual(preview({ a: 1 }), { preview: '{"a":1}', bytes: 7, truncated: false });
  });

  it('definitions keep content but hide header values and secret props', () => {
    const out = redactDefinition({ headers: [{ key: 'Cookie', value: r() }, { key: 'Accept', value: 'json' }], tls: { passphrase: r() }, body: 'ok' });
    assert.deepEqual(out, { headers: [{ key: 'Cookie', value: '[redacted]' }, { key: 'Accept', value: 'json' }], tls: { passphrase: '[redacted]' }, body: 'ok' });
    assert.equal(containsRedacted(out), true);
    assert.equal(containsRedacted({ a: ['x'] }), false);
  });
});

describe('§7 error mapping', () => {
  it('maps statuses and reasons', () => {
    const h = new Headers({ 'retry-after': '3' });
    assert.equal(fromApiResponse(401, {}).code, 'unauthorized');
    assert.equal(fromApiResponse(403, { error: 'Forbidden', needed: 'admin' }).code, 'forbidden_scope');
    assert.equal(fromApiResponse(403, { reason: 'egress_denied' }).code, 'egress_denied');
    assert.equal(fromApiResponse(404, {}).code, 'not_found');
    assert.deepEqual(fromApiResponse(412, { version: 9, environment: {} }).details, { status: 412, currentVersion: 9 });
    assert.equal(fromApiResponse(428, { version: 2 }).code, 'version_required');
    assert.equal(fromApiResponse(429, {}, h).details.retryAfter, 3);
    assert.equal(fromApiResponse(400, { error: 'bad' }).code, 'validation_failed');
    assert.equal(fromApiResponse(409, { reason: 'lease_held' }).code, 'lease_held');
    assert.equal(fromApiResponse(503, { reason: 'failover_in_progress' }, h).details.retryAfter, 3);
    assert.equal(fromApiResponse(500, 'oops').code, 'api_error');
  });
});
