import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { extractBearer, roleAtLeast } from './api-keys.js';

describe('api-keys helpers', () => {
  it('roleAtLeast respects admin > editor > viewer', () => {
    assert.equal(roleAtLeast('admin', 'viewer'), true);
    assert.equal(roleAtLeast('admin', 'editor'), true);
    assert.equal(roleAtLeast('editor', 'viewer'), true);
    assert.equal(roleAtLeast('viewer', 'editor'), false);
    assert.equal(roleAtLeast('editor', 'admin'), false);
  });

  it('extractBearer reads Authorization header', () => {
    const key = ['mkr', randomBytes(6).toString('hex')].join('_');
    const req = {
      headers: { authorization: `Bearer ${key}` }
    } as any;
    assert.equal(extractBearer(req), key);
    assert.equal(extractBearer({ headers: {} } as any), null);
  });
});

describe('bootstrap admin key id', () => {
  it('is stable for one key, differs per key, is a UUID and does not contain the key', async () => {
    const { bootstrapKeyId } = await import('./api-keys.js');
    const { randomBytes } = await import('node:crypto');
    const a = `mkr_${randomBytes(16).toString('hex')}`;
    const b = `mkr_${randomBytes(16).toString('hex')}`;
    assert.equal(bootstrapKeyId(a), bootstrapKeyId(a));
    assert.notEqual(bootstrapKeyId(a), bootstrapKeyId(b));
    assert.match(bootstrapKeyId(a), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(!bootstrapKeyId(a).includes(a.slice(4, 12)));
  });
});
