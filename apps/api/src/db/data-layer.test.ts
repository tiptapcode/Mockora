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
});
