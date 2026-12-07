import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

describe('EnvironmentStore file mode', () => {
  let dataDir: string;
  let store: import('./store.js').EnvironmentStore;

  before(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'mockora-store-'));
    process.env.MOCKORA_MODE = 'desktop';
    process.env.MOCKORA_DATA_DIR = dataDir;
    delete process.env.DATABASE_URL;
    const mod = await import('./store.js');
    store = new mod.EnvironmentStore();
    await store.init();
  });

  after(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('boots with local org/workspace and no environments when empty', () => {
    assert.ok(store.listOrganizations().length >= 1);
    assert.ok(store.listWorkspaces().length >= 1);
    assert.equal(store.list().length, 0);
    assert.equal(store.getMode(), 'file');
  });

  it('creates empty environments (no sample routes)', async () => {
    const ws = store.listWorkspaces()[0]!;
    const env = await store.create({
      name: 'Environment 1',
      workspaceId: ws.id
    });
    assert.equal(env.name, 'Environment 1');
    assert.equal(env.routes.length, 0);
    assert.equal(env.protocols.graphql.operations.length, 0);
    assert.ok(store.get(env.id));
    const ok = await store.remove(env.id);
    assert.equal(ok, true);
    assert.ok(!store.get(env.id));
  });

  it('does not seed an environment on workspace create by default', async () => {
    const org = store.listOrganizations()[0]!;
    const ws = await store.createWorkspace({
      organizationId: org.id,
      name: 'Empty WS'
    });
    assert.equal(store.list(ws.id).length, 0);
  });

  it('can optionally seed an empty environment', async () => {
    const org = store.listOrganizations()[0]!;
    const ws = await store.createWorkspace({
      organizationId: org.id,
      name: 'Seeded WS',
      seedEnvironment: true
    });
    const envs = store.list(ws.id);
    assert.equal(envs.length, 1);
    assert.equal(envs[0]!.name, 'Environment 1');
    assert.equal(envs[0]!.routes.length, 0);
  });

  it('allocates next free port', async () => {
    const ws = store.listWorkspaces()[0]!;
    const a = await store.create({ name: 'P1', workspaceId: ws.id });
    const b = await store.create({ name: 'P2', workspaceId: ws.id });
    assert.notEqual(a.port, b.port);
    await store.remove(a.id);
    await store.remove(b.id);
  });
  it('names are unique after NFKC, case folding, trimming and collapsed whitespace; other scripts stay distinct', async () => {
    const conflicts = async (a: string, b: string) => {
      await store.createOrganization({ name: a });
      await assert.rejects(store.createOrganization({ name: b }), (err: { reason?: string; status?: number }) => err.reason === 'organization_exists' && err.status === 409, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    };
    await conflicts('Caf\u00e9 One', 'Cafe\u0301 ONE'); // NFC vs NFD
    await conflicts('Acme Two', '\uff21\uff43\uff4d\uff45 \uff34\uff57\uff4f'); // full-width letters
    await conflicts('Spaced Three', '  spaced \t  three '); // collapsed whitespace
    await conflicts('Stra\u00dfe Four', 'STRASSE FOUR'); // sharp s
    // a Cyrillic look-alike is a different name here (confusables are out of scope)
    await store.createOrganization({ name: 'Acme Five' });
    const lookalike = await store.createOrganization({ name: '\u0410cme Five' });
    assert.ok(lookalike.id);
    // workspaces: same rule, per organization
    const org = await store.createOrganization({ name: 'Workspace Host' });
    const other = await store.createOrganization({ name: 'Workspace Other' });
    await store.createWorkspace({ organizationId: org.id, name: 'Orders Hub' });
    await assert.rejects(store.createWorkspace({ organizationId: org.id, name: 'ORDERS   hub' }), (err: { reason?: string }) => err.reason === 'workspace_exists');
    const ok = await store.createWorkspace({ organizationId: other.id, name: 'ORDERS   hub' });
    assert.ok(ok.id);
  });
});
