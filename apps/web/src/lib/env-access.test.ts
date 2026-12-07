import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { envAccess } from './env-access';

describe('U3: per-environment access', () => {
  it('uses the role the server reports for the environment (shares included)', () => {
    assert.deepEqual(envAccess({ e1: 'editor' }, 'e1', 'viewer'), { role: 'editor', canEdit: true });
    assert.deepEqual(envAccess({ e1: 'viewer' }, 'e1', 'viewer'), { role: 'viewer', canEdit: false });
    assert.deepEqual(envAccess({ e1: 'admin' }, 'e1', 'admin'), { role: 'admin', canEdit: true });
  });
  it('a reported null (no access) is read-only', () => {
    assert.equal(envAccess({ e1: null }, 'e1', 'viewer').canEdit, false);
  });
  it('falls back to the signed-in role, and auth off stays editable', () => {
    assert.deepEqual(envAccess(undefined, 'e1', 'viewer'), { role: 'viewer', canEdit: false });
    assert.deepEqual(envAccess({}, 'e1', 'editor'), { role: 'editor', canEdit: true });
    assert.deepEqual(envAccess(undefined, null, null), { role: null, canEdit: true });
  });
});
