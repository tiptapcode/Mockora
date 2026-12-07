#!/usr/bin/env node
/**
 * DV-1 / DV-2: start (or stop) the local dev Postgres + Redis.
 *   node scripts/dev-infra.mjs up     # docker compose -f docker-compose.dev.yml up -d --wait postgres redis
 *   node scripts/dev-infra.mjs down
 * Fails fast, pointing at `npm run dev:file`, when Docker is missing or the
 * ports are taken by something other than this stack.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureDevPassword, loadDotEnv, portInUse, resolveDevEnv } from './lib/dev-env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compose = ['compose', '-f', 'docker-compose.dev.yml'];
const hint = 'Run without Docker instead: npm run dev:file (file storage, no Postgres/Redis).';

function fail(msg) {
  console.error(`dev:infra: ${msg}\n${hint}`);
  process.exit(2);
}

export async function infraUp(env) {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    fail('Docker is not installed or the daemon is not running.');
  }
  const running = spawnSync('docker', [...compose, 'ps', '--status', 'running', '--services'], {
    cwd: root,
    env,
    encoding: 'utf8'
  });
  const ours = new Set((running.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean));
  for (const [service, port] of [
    ['postgres', env.POSTGRES_PORT || 5432],
    ['redis', env.REDIS_PORT || 6379]
  ]) {
    if (!ours.has(service) && (await portInUse(port))) {
      fail(
        `port ${port} (${service}) is already in use by another process. ` +
          `Stop it, or set ${service === 'postgres' ? 'POSTGRES_PORT' : 'REDIS_PORT'} in .env.`
      );
    }
  }
  const up = spawnSync('docker', [...compose, 'up', '-d', '--wait', 'postgres', 'redis'], {
    cwd: root,
    env,
    stdio: 'inherit'
  });
  if (up.status !== 0) fail('docker compose up failed (see above).');
  console.log(
    `dev:infra: Postgres on localhost:${env.POSTGRES_PORT || 5432}, Redis on localhost:${env.REDIS_PORT || 6379}`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2] || 'up';
  let env;
  try {
    const { created } = ensureDevPassword(root);
    if (created) console.log('dev:infra: generated a local Postgres password into .env (MOCKORA_DEV_PG_PASSWORD)');
    env = resolveDevEnv('postgres', { file: loadDotEnv(root) });
  } catch (err) {
    fail(err.message);
  }
  if (cmd === 'down') {
    const r = spawnSync('docker', [...compose, 'down'], { cwd: root, env, stdio: 'inherit' });
    process.exit(r.status ?? 1);
  } else if (cmd === 'up') {
    await infraUp(env);
  } else {
    fail(`unknown command ${cmd} (use up or down)`);
  }
}
