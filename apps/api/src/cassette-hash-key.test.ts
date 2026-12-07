import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hashBody } from '@mockora/runtime';
import { OrgHashKeys, deriveOrgHashKey, newMasterSecret } from './cassette-hash-key.js';

describe('H-7 per-org cassette hash keys', () => {
  it('derives a stable 256-bit key per org; orgs and masters never share one', () => {
    const master = newMasterSecret();
    const a1 = deriveOrgHashKey(master, 'org-a');
    assert.match(a1, /^[0-9a-f]{64}$/);
    assert.equal(deriveOrgHashKey(master, 'org-a'), a1);
    assert.notEqual(deriveOrgHashKey(master, 'org-b'), a1);
    assert.notEqual(deriveOrgHashKey(newMasterSecret(), 'org-a'), a1);
    assert.throws(() => deriveOrgHashKey('', 'org-a'));
  });

  it('the same body hashes differently per org and never as plain SHA-256', () => {
    const master = newMasterSecret();
    const body = Buffer.from('{"pin":"1234"}');
    const a = hashBody(body, 'application/json', deriveOrgHashKey(master, 'org-a'));
    const b = hashBody(body, 'application/json', deriveOrgHashKey(master, 'org-b'));
    assert.match(a, /^hmac-sha256:/);
    assert.notEqual(a, b);
    assert.notEqual(a, hashBody(body, 'application/json'));
  });

  it('loads the master once and caches per-org keys', async () => {
    let loads = 0;
    const keys = new OrgHashKeys(async () => {
      loads++;
      return 'master-secret';
    });
    const [x, y] = await Promise.all([keys.forOrg('o1'), keys.forOrg('o1')]);
    assert.equal(x, y);
    await keys.forOrg('o2');
    assert.equal(loads, 1);
    assert.equal(x, deriveOrgHashKey('master-secret', 'o1'));
  });
});
