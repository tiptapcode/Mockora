/**
 * A2 / EN-42: cassette appends carry the writer's fencing token; once a newer
 * owner has advanced the fence, a deposed owner's late write is rejected.
 * Needs MOCKORA_TEST_DATABASE_URL (a throwaway database is created and dropped).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { gatedDescribe } from '../../test/gate.mjs';

const ADMIN_URL = process.env.MOCKORA_TEST_DATABASE_URL || '';
const skip = !ADMIN_URL && 'MOCKORA_TEST_DATABASE_URL not set';

function interaction(sequence: number) {
  return {
    id: `txn_${sequence}`,
    sequence,
    state_required: '',
    state_next: `s${sequence}`,
    recordedAt: new Date().toISOString(),
    request: { method: 'GET', path: `/p${sequence}`, headers: {}, body_hash: 'empty' },
    response: { status: 200, headers: {}, body: 'x', bodyEncoding: 'utf8' as const }
  };
}

gatedDescribe('fencing tokens on cassette writes (EN-42)', skip, () => {
  const name = `mockora_fence_${Date.now().toString(36)}`;
  let mod: typeof import('./repository.js');
  let pool: typeof import('./pool.js');
  let repo: InstanceType<typeof import('./repository.js').ControlPlaneRepository>;
  let envId: string;

  before(async () => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    process.env.DATABASE_URL = url.toString();
    delete process.env.MOCKORA_MODE;
    pool = await import('./pool.js');
    mod = await import('./repository.js');
    await pool.migrate();
    repo = new mod.ControlPlaneRepository();
    await repo.ensureSeed();
    const ws = (await repo.listWorkspaces())[0]!;
    const env = await repo.createEnvironment(ws.id, { name: 'fence', port: 4999 });
    envId = env.id;
  });
  after(async () => {
    await pool?.closePool();
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
    delete process.env.DATABASE_URL;
  });

  it('a write with a stale token is rejected; the current owner writes fine', async () => {
    assert.equal(await repo.advanceFence(envId, 3, 'owner-a'), 3);
    await repo.appendCassetteInteraction(envId, interaction(1), 3);
    // owner B takes over with token 4
    assert.equal(await repo.advanceFence(envId, 4, 'owner-b'), 4);
    await assert.rejects(
      repo.appendCassetteInteraction(envId, interaction(2), 3),
      (err: unknown) => err instanceof mod.StaleFenceError && err.token === 3
    );
    await repo.appendCassetteInteraction(envId, interaction(3), 4);
    const doc = await repo.getCassette(envId);
    assert.deepEqual(
      doc.interactions.map((i) => i.sequence),
      [1, 3]
    );
  });

  it('the fence never moves backwards; a stale owner cannot re-claim it', async () => {
    await assert.rejects(repo.advanceFence(envId, 2, 'old'), mod.StaleFenceError);
    const row = await new pg.Client({ connectionString: process.env.DATABASE_URL });
    await row.connect();
    const r = await row.query('SELECT token, owner FROM environment_fences WHERE environment_id = $1', [envId]);
    await row.end();
    assert.equal(Number(r.rows[0].token), 4);
    assert.equal(r.rows[0].owner, 'owner-b');
  });
  it('N-4: a stalled append and a fence advance never interleave (check + insert are atomic)', async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    await admin.query(`
      CREATE OR REPLACE FUNCTION mockora_test_slow_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW.document->>'id' = 'txn_slow' THEN PERFORM pg_sleep(1.5); END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await admin.query(`CREATE TRIGGER mockora_test_slow BEFORE INSERT ON cassette_interactions
      FOR EACH ROW EXECUTE FUNCTION mockora_test_slow_insert()`);
    try {
      // owner B (token 4) appends; the insert stalls 1.5 s inside the statement
      const slow = { ...interaction(50), id: 'txn_slow' };
      let appendDoneAt = 0;
      const append = repo.appendCassetteInteraction(envId, slow, 4).then(
        () => (appendDoneAt = Date.now()),
        (err) => {
          appendDoneAt = Date.now();
          throw err;
        }
      );
      await new Promise((r) => setTimeout(r, 300));
      // owner C takes over with token 5 while B's append is still running
      await repo.advanceFence(envId, 5, 'owner-c');
      const advancedAt = Date.now();
      await append;
      assert.ok(
        appendDoneAt <= advancedAt,
        `the token-4 append committed ${appendDoneAt - advancedAt} ms AFTER the fence moved to 5`
      );
      // and once the fence is at 5, a token-4 append is refused
      await assert.rejects(
        repo.appendCassetteInteraction(envId, interaction(51), 4),
        (err: unknown) => err instanceof mod.StaleFenceError
      );
      const r = await admin.query('SELECT token FROM environment_fences WHERE environment_id = $1', [envId]);
      assert.equal(Number(r.rows[0].token), 5);
    } finally {
      await admin.query('DROP TRIGGER IF EXISTS mockora_test_slow ON cassette_interactions');
      await admin.query('DROP FUNCTION IF EXISTS mockora_test_slow_insert()');
      await admin.end();
    }
  });
});
