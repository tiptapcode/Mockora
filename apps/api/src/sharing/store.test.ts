import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { hashInviteToken, inviteLink, newInviteToken } from './routes.js';
import { higherShareRole, publicInvitation, SharingStore, type NewInvitation } from './store.js';

delete process.env.DATABASE_URL;

describe('SH-1 sharing store (file mode)', () => {
  let dir: string;
  let store: SharingStore;
  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'mockora-share-'));
    store = new SharingStore();
    await store.init(dir);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const base = (over: Partial<NewInvitation> = {}): NewInvitation => ({
    organizationId: 'o1',
    workspaceId: 'w1',
    resourceType: 'folder',
    resourceId: 'f1',
    environmentId: 'e1',
    email: 'ana@example.com',
    role: 'editor',
    invitedBy: 'session:tim',
    inviterName: 'Tim',
    tokenHash: hashInviteToken(newInviteToken()),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...over
  });

  it('tokens are random, hashed and carried in the link fragment', () => {
    const t = newInviteToken();
    assert.notEqual(t, newInviteToken());
    assert.ok(t.length > 40);
    assert.match(hashInviteToken(t), /^[0-9a-f]{64}$/);
    assert.equal(inviteLink(t, 'https://s.example.com'), `https://s.example.com/invite#token=${encodeURIComponent(t)}`);
  });

  it('idempotent per (resource, email) while open; the file holds hashes only', async () => {
    const raw = newInviteToken();
    const first = await store.createOrGet(base({ tokenHash: hashInviteToken(raw) }));
    const second = await store.createOrGet(base());
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.row.id, first.row.id);
    const text = readFileSync(path.join(dir, 'sharing.json'), 'utf8');
    assert.doesNotMatch(text, new RegExp(raw.replace(/[-_]/g, '.')));
    assert.equal('tokenHash' in publicInvitation(first.row), false);
  });

  it('an expired open invitation is replaced by a new one and cannot be accepted', async () => {
    const old = await store.createOrGet(base({ email: 'late@example.com', expiresAt: new Date(Date.now() - 1000).toISOString() }));
    assert.equal(publicInvitation(old.row).status, 'expired');
    assert.equal(await store.accept(old.row.id, 'session:late', { resourceType: 'folder', resourceId: 'f1', email: 'late@example.com', environmentId: 'e1', workspaceId: 'w1', organizationId: 'o1', role: 'viewer', addedBy: 'session:tim' }), null);
    const fresh = await store.createOrGet(base({ email: 'late@example.com' }));
    assert.equal(fresh.created, true);
    assert.notEqual(fresh.row.id, old.row.id);
  });

  it('accept is single use, adds the member, and folder shares count on their environment', async () => {
    const { row } = await store.createOrGet(base({ email: 'm@example.com' }));
    const member = { resourceType: 'folder' as const, resourceId: 'f1', email: 'm@example.com', environmentId: 'e1', workspaceId: 'w1', organizationId: 'o1', role: 'editor' as const, addedBy: 'session:tim' };
    assert.ok(await store.accept(row.id, 'session:m', member));
    assert.equal(await store.accept(row.id, 'session:other', member), null);
    assert.equal(await store.roleOnEnvironment('session:m', 'e1', 'w1'), 'editor');
    assert.equal(await store.roleOnEnvironment('session:m', 'e2', 'w2'), null);
    assert.equal(await store.setMemberRole({ resourceType: 'folder', resourceId: 'f1' }, 'session:m', 'viewer'), true);
    assert.equal(await store.roleOnEnvironment('session:m', 'e1', 'w1'), 'viewer');
    assert.equal(await store.removeMember({ resourceType: 'folder', resourceId: 'f1' }, 'session:m'), true);
    assert.equal(await store.roleOnEnvironment('session:m', 'e1', 'w1'), null);
  });

  it('revoke and rotate only touch open invitations; data survives a restart', async () => {
    const { row } = await store.createOrGet(base({ email: 'r@example.com' }));
    const rotated = await store.rotate(row.id, hashInviteToken(newInviteToken()), new Date(Date.now() + 7_200_000).toISOString());
    assert.ok(rotated && rotated.tokenHash !== row.tokenHash);
    assert.equal(await store.revoke(row.id), true);
    assert.equal(await store.revoke(row.id), false);
    assert.equal(await store.rotate(row.id, 'x', new Date().toISOString()), null);
    const again = new SharingStore();
    await again.init(dir);
    assert.equal(publicInvitation((await again.get(row.id))!).status, 'revoked');
  });

  it('higherShareRole', () => {
    assert.equal(higherShareRole('viewer', 'editor'), 'editor');
    assert.equal(higherShareRole(null, 'viewer'), 'viewer');
    assert.equal(higherShareRole(null, null), null);
  });

  it('removeWorkspace drops memberships and revokes open invites for that workspace', async () => {
    const open = await store.createOrGet(
      base({
        email: 'ws-clean@example.com',
        resourceType: 'workspace',
        resourceId: 'w-clean',
        workspaceId: 'w-clean',
        environmentId: null
      })
    );
    assert.ok(
      await store.accept(open.row.id, 'session:ws', {
        resourceType: 'workspace',
        resourceId: 'w-clean',
        email: 'ws-clean@example.com',
        environmentId: null,
        workspaceId: 'w-clean',
        organizationId: 'o1',
        role: 'viewer',
        addedBy: 'session:tim'
      })
    );
    const other = await store.createOrGet(
      base({
        email: 'keep@example.com',
        resourceType: 'workspace',
        resourceId: 'w-keep',
        workspaceId: 'w-keep',
        environmentId: null
      })
    );
    const out = await store.removeWorkspace('w-clean');
    assert.equal(out.members, 1);
    assert.equal(out.invitations, 0);
    assert.equal(await store.member({ resourceType: 'workspace', resourceId: 'w-clean' }, 'session:ws'), null);
    assert.equal(publicInvitation((await store.get(other.row.id))!).status, 'pending');
  });

  it('removeOrganization drops org-scoped memberships and revokes open invites', async () => {
    const open = await store.createOrGet(
      base({
        email: 'org-clean@example.com',
        organizationId: 'org-gone',
        workspaceId: 'w-org',
        resourceType: 'folder',
        resourceId: 'f-org',
        environmentId: 'e-org'
      })
    );
    assert.ok(
      await store.accept(open.row.id, 'session:org', {
        resourceType: 'folder',
        resourceId: 'f-org',
        email: 'org-clean@example.com',
        environmentId: 'e-org',
        workspaceId: 'w-org',
        organizationId: 'org-gone',
        role: 'editor',
        addedBy: 'session:tim'
      })
    );
    const pending = await store.createOrGet(
      base({
        email: 'org-pending@example.com',
        organizationId: 'org-gone',
        workspaceId: 'w-org',
        resourceType: 'folder',
        resourceId: 'f-org2',
        environmentId: 'e-org'
      })
    );
    const out = await store.removeOrganization('org-gone');
    assert.equal(out.members, 1);
    assert.equal(out.invitations, 1);
    assert.equal(publicInvitation((await store.get(pending.row.id))!).status, 'revoked');
    assert.equal((await store.allMembers()).some((m) => m.organizationId === 'org-gone'), false);
  });

  it('allMembers returns every membership (file mode)', async () => {
    const before = (await store.allMembers()).length;
    const { row } = await store.createOrGet(base({ email: 'all@example.com', resourceId: 'f-all' }));
    await store.accept(row.id, 'session:all', {
      resourceType: 'folder',
      resourceId: 'f-all',
      email: 'all@example.com',
      environmentId: 'e1',
      workspaceId: 'w1',
      organizationId: 'o1',
      role: 'viewer',
      addedBy: 'session:tim'
    });
    assert.ok((await store.allMembers()).length >= before + 1);
  });
});
