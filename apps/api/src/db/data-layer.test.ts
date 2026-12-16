/**
 * Schema from migrations 016 and 017: indexes, RLS, cassette primary key,
 * and the audit/route plans once the tables are large enough to matter.
 * Needs MOCKORA_TEST_DATABASE_URL (a throwaway database is created and dropped).
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import pg from 'pg';
import { gatedDescribe } from '../../test/gate.mjs';

const ADMIN_URL = process.env.MOCKORA_TEST_DATABASE_URL || '';
const skip = !ADMIN_URL && 'MOCKORA_TEST_DATABASE_URL not set';

gatedDescribe('data-layer migrations', skip, () => {
  const name = `mockora_layer_${Date.now().toString(36)}`;
  let poolMod: typeof import('./pool.js');
  let url = '';

  before(async () => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const next = new URL(ADMIN_URL);
    next.pathname = `/${name}`;
    url = next.toString();
    process.env.DATABASE_URL = url;
    delete process.env.MOCKORA_MODE;
    poolMod = await import('./pool.js');
    await poolMod.migrate();
  });

  after(async () => {
    await poolMod?.closePool();
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
    delete process.env.DATABASE_URL;
  });

  it('builds the search and audit indexes and drops the unused ones', async () => {
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    const names = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
    );
    const have = new Set(names.rows.map((r) => r.indexname));
    for (const index of [
      'idx_mcp_audit_env_at',
      'idx_route_index_updated',
      'idx_route_index_path_trgm',
      'idx_route_index_name_trgm',
      'idx_route_index_ws_method_updated',
      'idx_environments_port',
      'idx_invitations_open_ci',
      'cassette_interactions_pkey'
    ]) {
      assert.ok(have.has(index), index);
    }
    for (const gone of [
      'idx_environments_definition_gin',
      'idx_route_index_path',
      'idx_route_index_method',
      'idx_api_keys_prefix',
      'idx_workspaces_department',
      'idx_invitations_open'
    ]) {
      assert.equal(have.has(gone), false, gone);
    }
    const rls = await db.query<{ relrowsecurity: boolean }>(
      `SELECT relrowsecurity FROM pg_class WHERE relname = 'environments'`
    );
    assert.equal(rls.rows[0]?.relrowsecurity, true);
    const policies = await db.query(`SELECT polname FROM pg_policy WHERE polname = 'mockora_org_isolation'`);
    assert.ok((policies.rowCount ?? 0) >= 8);
    await db.end();
  });

  it('an unfenced cassette append is rejected after the fence moves', async () => {
    const { ControlPlaneRepository, StaleFenceError } = await import('./repository.js');
    const repo = new ControlPlaneRepository();
    await repo.ensureSeed();
    const ws = (await repo.listWorkspaces())[0]!;
    const env = await repo.createEnvironment(ws.id, { name: 'layer', port: 4888 });
    await repo.advanceFence(env.id, 1, 'owner');
    await assert.rejects(
      repo.appendCassetteInteraction(env.id, {
        id: 'txn_1',
        sequence: 1,
        state_required: '',
        state_next: 's',
        recordedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/p', headers: {}, body_hash: 'empty' },
        response: { status: 200, headers: {}, body: 'x', bodyEncoding: 'utf8' }
      }),
      (err: unknown) => err instanceof StaleFenceError
    );
  });

  it('putCassette batch-inserts, trims to the cap, and fenced append keeps the newest rows', async () => {
    process.env.MOCKORA_CASSETTE_MAX_ROWS = '3';
    const { ControlPlaneRepository } = await import('./repository.js');
    const repo = new ControlPlaneRepository();
    await repo.ensureSeed();
    const ws = (await repo.listWorkspaces())[0]!;
    const env = await repo.createEnvironment(ws.id, { name: 'cassette-cap', port: 4889 });
    const mk = (sequence: number) => ({
      id: `txn_${sequence}`,
      sequence,
      state_required: '',
      state_next: `s${sequence}`,
      recordedAt: new Date().toISOString(),
      request: { method: 'GET', path: `/p${sequence}`, headers: {}, body_hash: 'empty' },
      response: { status: 200, headers: {}, body: 'x', bodyEncoding: 'utf8' as const }
    });
    await repo.putCassette(env.id, { interactions: [mk(1), mk(2), mk(3), mk(4), mk(5)] });
    let doc = await repo.getCassette(env.id);
    assert.equal(doc.interactions.length, 3);
    assert.deepEqual(
      doc.interactions.map((i) => i.sequence),
      [3, 4, 5]
    );
    await repo.advanceFence(env.id, 2, 'owner-a');
    await repo.appendCassetteInteraction(env.id, mk(6), 2);
    doc = await repo.getCassette(env.id);
    assert.equal(doc.interactions.length, 3);
    assert.deepEqual(
      doc.interactions.map((i) => i.sequence),
      [4, 5, 6]
    );
    await repo.clearCassette(env.id);
    assert.equal((await repo.getCassette(env.id)).interactions.length, 0);
    delete process.env.MOCKORA_CASSETTE_MAX_ROWS;
  });

  it('repairRouteIndex backfills missing rows and searchRoutes filters by method and text', async () => {
    const { createDefaultRoute } = await import('@mockora/shared');
    const { ControlPlaneRepository } = await import('./repository.js');
    const repo = new ControlPlaneRepository();
    await repo.ensureSeed();
    const ws = (await repo.listWorkspaces())[0]!;
    const route = createDefaultRoute({
      method: 'GET',
      path: '/payments/checkout',
      documentation: 'Checkout'
    });
    const env = await repo.createEnvironment(ws.id, {
      name: 'routes',
      port: 4890,
      routes: [route]
    });
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await db.query(`DELETE FROM route_index WHERE environment_id = $1`, [env.id]);
    await db.end();
    await repo.repairRouteIndex();
    const hits = await repo.searchRoutes({ q: 'checkout', workspaceId: ws.id, method: 'GET', limit: 10 });
    assert.ok(hits.some((h) => h.routeId === route.id && h.path.includes('payments')));
    await repo.rebuildRouteIndex();
    await repo.setEnvToken(env.id, 'hash', 'mkr_ab');
    assert.equal((await repo.getEnvToken(env.id))?.tokenPrefix, 'mkr_ab');
  });

  it('audit prune/init, record and filtered list use the partitioned table', async () => {
    const { AuditLog } = await import('../auth/audit.js');
    const audit = new AuditLog();
    process.env.MOCKORA_AUDIT_RETENTION_DAYS = '30';
    await audit.init(null);
    const row = await audit.record({
      tokenId: 'tok',
      tokenName: 't',
      actor: 'test',
      tool: 'ping',
      method: 'GET',
      path: '/api/health',
      environmentId: null,
      status: 200,
      result: 'ok'
    });
    const listed = await audit.list({ limit: 5, before: new Date(Date.now() + 60_000).toISOString() });
    assert.ok(listed.some((e) => e.id === row.id));
    delete process.env.MOCKORA_AUDIT_RETENTION_DAYS;
  });

  it('api key list filters by kind and createdBy in Postgres', async () => {
    const { ApiKeyStore } = await import('../auth/api-keys.js');
    const keys = new ApiKeyStore();
    await keys.init({});
    const created = await keys.create({
      name: 'scoped',
      role: 'viewer',
      kind: 'personal',
      createdBy: 'session:cov'
    });
    const id = created.key.id;
    const byKind = await keys.list({ kind: 'personal' });
    assert.ok(byKind.some((k) => k.id === id));
    const byActor = await keys.list({ createdBy: 'session:cov' });
    assert.ok(byActor.some((k) => k.id === id));
    assert.equal((await keys.list({ kind: 'api-key', createdBy: 'session:cov' })).length, 0);
  });

  it('sharing removeWorkspace/removeOrganization cast UUIDs on the Postgres path', async () => {
    const { SharingStore } = await import('../sharing/store.js');
    const { hashInviteToken, newInviteToken } = await import('../sharing/routes.js');
    const { ControlPlaneRepository } = await import('./repository.js');
    const repo = new ControlPlaneRepository();
    await repo.ensureSeed();
    const org = (await repo.listOrganizations())[0]!;
    const ws = (await repo.listWorkspaces(org.id))[0]!;
    const sharing = new SharingStore();
    await sharing.init(null);
    const open = await sharing.createOrGet({
      organizationId: org.id,
      workspaceId: ws.id,
      resourceType: 'workspace',
      resourceId: ws.id,
      environmentId: null,
      email: 'db-share@example.com',
      role: 'viewer',
      invitedBy: 'session:tim',
      inviterName: 'Tim',
      tokenHash: hashInviteToken(newInviteToken()),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString()
    });
    assert.ok(
      await sharing.accept(open.row.id, 'session:db', {
        resourceType: 'workspace',
        resourceId: ws.id,
        email: 'db-share@example.com',
        environmentId: null,
        workspaceId: ws.id,
        organizationId: org.id,
        role: 'viewer',
        addedBy: 'session:tim'
      })
    );
    const pending = await sharing.createOrGet({
      organizationId: org.id,
      workspaceId: ws.id,
      resourceType: 'workspace',
      resourceId: ws.id,
      environmentId: null,
      email: 'db-pending@example.com',
      role: 'editor',
      invitedBy: 'session:tim',
      inviterName: 'Tim',
      tokenHash: hashInviteToken(newInviteToken()),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString()
    });
    const wsOut = await sharing.removeWorkspace(ws.id);
    assert.ok(wsOut.members >= 1);
    assert.equal(await sharing.member({ resourceType: 'workspace', resourceId: ws.id }, 'session:db'), null);
    // reopen a membership under a fresh workspace so org cleanup has something to delete
    const ws2 = await repo.createWorkspace({
      name: `layer-share-${Date.now().toString(36)}`,
      organizationId: org.id
    });
    const again = await sharing.createOrGet({
      organizationId: org.id,
      workspaceId: ws2.id,
      resourceType: 'workspace',
      resourceId: ws2.id,
      environmentId: null,
      email: 'db-org@example.com',
      role: 'viewer',
      invitedBy: 'session:tim',
      inviterName: 'Tim',
      tokenHash: hashInviteToken(newInviteToken()),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString()
    });
    await sharing.accept(again.row.id, 'session:org', {
      resourceType: 'workspace',
      resourceId: ws2.id,
      email: 'db-org@example.com',
      environmentId: null,
      workspaceId: ws2.id,
      organizationId: org.id,
      role: 'viewer',
      addedBy: 'session:tim'
    });
    const orgOut = await sharing.removeOrganization(org.id);
    assert.ok(orgOut.members >= 1);
    assert.ok((await sharing.allMembers()).every((m) => m.organizationId !== org.id));
    void pending;
  });

  it('migrate is idempotent and rejects a drifted checksum', async () => {
    await poolMod.migrate();
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await db.query(`UPDATE schema_migrations SET checksum = 'drift' WHERE id = '017_search_and_audit_indexes'`);
    await db.end();
    const { MigrationDriftError } = poolMod;
    await assert.rejects(poolMod.migrate(), (err: unknown) => err instanceof MigrationDriftError);
    const fix = new pg.Client({ connectionString: url });
    await fix.connect();
    const sql = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('./migrations/017_search_and_audit_indexes.sql', import.meta.url), 'utf8')
    );
    const { createHash } = await import('node:crypto');
    const checksum = createHash('sha256').update(sql).digest('hex');
    await fix.query(`UPDATE schema_migrations SET checksum = $2 WHERE id = $1`, [
      '017_search_and_audit_indexes',
      checksum
    ]);
    await fix.end();
    await poolMod.migrate();
  });
});
