#!/usr/bin/env node
/**
 * Integration tests against real Postgres + Redis (docker-compose.test.yml):
 * starts the "test" profile, runs the lease/fencing unit tests and the
 * Postgres-mode, multi-instance and A2 failover HTTP suites, then always tears the containers (and their tmpfs data) down.
 *
 *   npm run test:integration            # build, up, test, down
 *   npm run test:integration -- --keep  # leave the containers running
 *   npm run test:infra:up / :down       # just the containers (prints the URLs)
 *
 * Point at your own servers instead with MOCKORA_TEST_DATABASE_URL /
 * MOCKORA_TEST_REDIS_URL set and --no-docker (the CI integration job does,
 * with service containers).
 *
 * The Postgres password is generated per run (crypto.randomBytes), never
 * committed. MOCKORA_REQUIRE_INTEGRATION=1 is set for the suites, so a
 * Postgres/Redis suite that would skip FAILS here instead (N-3).
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const infraUp = args.has('--infra-up');
const infraDown = args.has('--infra-down');
const keep = args.has('--keep') || infraUp;
const useDocker = !args.has('--no-docker');
const pgPassword = process.env.MOCKORA_TEST_PG_PASSWORD || randomBytes(18).toString('hex');
const pgPort = process.env.MOCKORA_TEST_PG_PORT || '54329';
const redisPort = process.env.MOCKORA_TEST_REDIS_PORT || '63799';
const compose = ['compose', '-f', 'docker-compose.test.yml', '--profile', 'test'];

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: root, stdio: 'inherit', ...opts });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

if (useDocker && spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
  console.error('docker is not available (or the daemon is not running).');
  console.error('Start Docker, or run against your own servers with --no-docker and');
  console.error('MOCKORA_TEST_DATABASE_URL / MOCKORA_TEST_REDIS_URL set.');
  process.exit(2);
}

const env = {
  ...process.env,
  MOCKORA_TEST_PG_PASSWORD: pgPassword,
  MOCKORA_TEST_DATABASE_URL:
    process.env.MOCKORA_TEST_DATABASE_URL ||
    `postgres://mockora:${pgPassword}@127.0.0.1:${pgPort}/mockora`,
  MOCKORA_TEST_REDIS_URL: process.env.MOCKORA_TEST_REDIS_URL || `redis://127.0.0.1:${redisPort}`,
  MOCKORA_REQUIRE_INTEGRATION: '1'
};

if (infraDown) {
  process.exit(run('docker', [...compose, 'down', '-v', '--remove-orphans'], { env }));
}
if (infraUp) {
  const up = run('docker', [...compose, 'up', '-d', '--wait'], { env });
  if (up === 0) {
    console.log('Test Postgres + Redis are up. For this shell:');
    console.log(`  export MOCKORA_TEST_DATABASE_URL='${env.MOCKORA_TEST_DATABASE_URL}'`);
    console.log(`  export MOCKORA_TEST_REDIS_URL='${env.MOCKORA_TEST_REDIS_URL}'`);
    console.log('Stop with npm run test:infra:down.');
  }
  process.exit(up);
}

let status = 1;
try {
  if (useDocker) {
    status = run('docker', [...compose, 'up', '-d', '--wait'], { env });
    if (status !== 0) throw new Error('docker compose up failed');
  }
  status = run('npm', ['run', 'build:packages'], { env });
  if (status === 0) status = run('npm', ['run', 'build', '-w', '@mockora/api'], { env });
  if (status === 0) {
    // A2 lease (Redis) and EN-42 fencing (Postgres) unit tests
    status = run(
      'npx',
      ['tsx', '--test', 'src/gateway/env-lease.test.ts', 'src/db/fencing.test.ts', 'src/db/data-layer.test.ts'],
      { env, cwd: path.join(root, 'apps/api') }
    );
  }
  if (status === 0) {
    status = run(
      process.execPath,
      [
        '--test',
        '--test-concurrency=1',
        'apps/api/test/http-postgres.test.mjs',
        'apps/api/test/http-data-entry-postgres.test.mjs',
        'apps/api/test/http-multi-instance.test.mjs',
        'apps/api/test/http-redis-authority.test.mjs',
        'apps/api/test/http-redis-crud-sse.test.mjs',
        'apps/api/test/http-tokens-postgres.test.mjs',
        'apps/api/test/http-sharing-postgres.test.mjs'
      ],
      { env }
    );
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  status = status || 1;
} finally {
  if (useDocker && !keep) run('docker', [...compose, 'down', '-v', '--remove-orphans'], { env });
}
process.exit(status);
