#!/usr/bin/env node
/**
 * §9 dev entry points.
 *   npm run dev           # Postgres + Redis (dev:infra), API + web
 *   npm run dev:file      # file storage, no Docker
 *   npm run dev:desktop   # desktop mode (file storage, Electron); DATABASE_URL/REDIS_URL unset (DV-6)
 * Reads .env (DV-3); shell variables win.
 */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevEnvError, ensureDevPassword, loadDotEnv, resolveDevEnv } from './lib/dev-env.mjs';
import { infraUp } from './dev-infra.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const mode = args.has('--desktop') ? 'desktop' : args.has('--file') ? 'file' : 'postgres';

let env;
try {
  if (mode === 'postgres') {
    const { created } = ensureDevPassword(root);
    if (created) console.log('dev: generated a local Postgres password into .env (MOCKORA_DEV_PG_PASSWORD)');
  }
  env = resolveDevEnv(mode, { file: loadDotEnv(root) });
} catch (err) {
  if (err instanceof DevEnvError) {
    console.error(`dev: ${err.message}`);
    process.exit(2);
  }
  throw err;
}

if (mode === 'postgres' && !args.has('--no-infra')) await infraUp(env);

const build = spawnSync('npm', ['run', 'build:packages'], { cwd: root, env, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);

const names = mode === 'desktop' ? 'api,web,desktop' : 'api,web';
const cmds = ['npm run dev -w @mockora/api', 'npm run dev -w @mockora/web'];
if (mode === 'desktop') cmds.push('npm run dev -w @mockora/desktop');
console.log(
  `dev: ${mode} mode` +
    (mode === 'postgres' ? ` (DATABASE_URL → ${new URL(env.DATABASE_URL).host}, REDIS_URL → ${new URL(env.REDIS_URL).host})` : '')
);
const child = spawn(
  path.join(root, 'node_modules', '.bin', 'concurrently'),
  ['-n', names, '-c', 'blue,green,magenta', ...cmds],
  { cwd: root, env, stdio: 'inherit' }
);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 0));
