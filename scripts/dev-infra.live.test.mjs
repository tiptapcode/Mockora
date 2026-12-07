#!/usr/bin/env node
/**
 * DV-1 live: `dev:infra up` really runs `docker compose up -d --wait` and
 * returns with Postgres and Redis healthy and reachable. Runs the real script
 * and compose file from a throwaway copy, under its own compose project and
 * free ports, so it never touches a developer's dev stack, volumes or .env.
 *
 * Needs Docker. Runs when MOCKORA_TEST_DOCKER=1 (CI sets it, and it then
 * fails if Docker is missing); otherwise the suite is skipped.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import Redis from 'ioredis';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const enabled = process.env.MOCKORA_TEST_DOCKER === '1';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Value of `key` in a dotenv file, or undefined (file may be missing). */
function dotenvValue(file, key) {
  for (const line of readFileSync(file, { encoding: 'utf8', flag: 'a+' }).split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0 && line.slice(0, eq).trim() === key) return line.slice(eq + 1).trim();
  }
  return undefined;
}

const PG_ENV_KEY = 'MOCKORA_DEV_PG_PASSWORD';

describe('DV-1 live: dev:infra brings up healthy Postgres + Redis', { skip: !enabled && 'set MOCKORA_TEST_DOCKER=1 (needs Docker)' }, () => {
  let work;
  let env;
  const project = `mockora-dv1-${randomBytes(4).toString('hex')}`;
  const compose = (...args) =>
    spawnSync('docker', ['compose', '-p', project, '-f', 'docker-compose.dev.yml', ...args], {
      cwd: work,
      env,
      encoding: 'utf8'
    });
  const infra = (cmd) =>
    spawnSync(process.execPath, ['scripts/dev-infra.mjs', cmd], { cwd: work, env, encoding: 'utf8' });

  before(async () => {
    assert.equal(spawnSync('docker', ['info'], { stdio: 'ignore' }).status, 0, 'Docker must be running for DV-1');
    work = mkdtempSync(path.join(tmpdir(), 'mockora-dv1-'));
    mkdirSync(path.join(work, 'scripts/lib'), { recursive: true });
    cpSync(path.join(root, 'scripts/dev-infra.mjs'), path.join(work, 'scripts/dev-infra.mjs'));
    cpSync(path.join(root, 'scripts/lib/dev-env.mjs'), path.join(work, 'scripts/lib/dev-env.mjs'));
    cpSync(path.join(root, 'docker-compose.dev.yml'), path.join(work, 'docker-compose.dev.yml'));
    writeFileSync(path.join(work, '.gitignore'), '.env\n');
    spawnSync('git', ['init', '-q'], { cwd: work });
    env = { ...process.env, COMPOSE_PROJECT_NAME: project, POSTGRES_PORT: String(await freePort()), REDIS_PORT: String(await freePort()) };
    for (const k of ['DATABASE_URL', 'REDIS_URL', PG_ENV_KEY, 'MOCKORA_MODE']) delete env[k];
  });

  after(() => {
    if (!work) return;
    // compose interpolates the generated value; any value works for `down`
    env[PG_ENV_KEY] = dotenvValue(path.join(work, '.env'), PG_ENV_KEY) || randomBytes(8).toString('hex');
    // throwaway project: remove its containers and volumes
    compose('down', '-v', '--remove-orphans');
    rmSync(work, { recursive: true, force: true });
  });

  it('up: generates a password, waits for health, and both services answer', async () => {
    const r = infra('up');
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, new RegExp(`Postgres on localhost:${env.POSTGRES_PORT}, Redis on localhost:${env.REDIS_PORT}`));

    const dotenv = path.join(work, '.env');
    assert.equal(statSync(dotenv).mode & 0o777, 0o600);
    const generated = dotenvValue(dotenv, PG_ENV_KEY);
    assert.match(generated ?? '', /^[0-9a-f]{48}$/, 'random 48-hex value generated into .env');

    // --wait returned only after the health checks passed
    const ps = compose('ps', '--format', 'json');
    const services = ps.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        const v = JSON.parse(line);
        return Array.isArray(v) ? v : [v];
      });
    for (const name of ['postgres', 'redis']) {
      const s = services.find((x) => x.Service === name);
      assert.ok(s, `${name} container exists`);
      assert.equal(s.State, 'running');
      assert.equal(s.Health, 'healthy');
    }

    const client = new pg.Client({
      host: '127.0.0.1',
      port: Number(env.POSTGRES_PORT),
      user: 'mockora',
      database: 'mockora',
      password: generated
    });
    await client.connect();
    assert.equal((await client.query('SELECT 1 AS one')).rows[0].one, 1);
    await client.end();

    const redis = new Redis({ host: '127.0.0.1', port: Number(env.REDIS_PORT), lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
    assert.equal(await redis.ping(), 'PONG');
    redis.disconnect();
  });

  it('up again is a no-op that reuses the stack and the password', () => {
    const before = readFileSync(path.join(work, '.env'), 'utf8');
    const r = infra('up');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(path.join(work, '.env'), 'utf8'), before);
  });

  it('down stops the services', () => {
    const r = infra('down');
    assert.equal(r.status, 0, r.stderr);
    const ps = compose('ps', '--status', 'running', '--services');
    assert.equal(ps.stdout.trim(), '');
  });
});
