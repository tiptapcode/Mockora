#!/usr/bin/env node
/**
 * Stages API + Next standalone + production node_modules for electron-builder extraResources.
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(__dirname, '..');
const repoRoot = join(desktopRoot, '../..');
const stage = join(desktopRoot, 'resources');

function mustExist(p, label) {
  if (!existsSync(p)) throw new Error(`Missing ${label}: ${p}`);
}

mustExist(join(repoRoot, 'apps/api/dist/index.js'), 'API build');
mustExist(
  join(repoRoot, 'apps/web/.next/standalone'),
  'Next standalone build (npm run build -w @mockora/web)'
);

rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, 'api'), { recursive: true });
mkdirSync(join(stage, 'web'), { recursive: true });
mkdirSync(join(stage, 'packages'), { recursive: true });

cpSync(join(repoRoot, 'apps/api/dist'), join(stage, 'api/dist'), { recursive: true });
cpSync(join(repoRoot, 'apps/api/package.json'), join(stage, 'api/package.json'));

for (const pkg of ['shared', 'runtime', 'cli']) {
  const src = join(repoRoot, 'packages', pkg);
  const dest = join(stage, 'packages', pkg);
  mkdirSync(dest, { recursive: true });
  cpSync(join(src, 'package.json'), join(dest, 'package.json'));
  cpSync(join(src, 'dist'), join(dest, 'dist'), { recursive: true });
  if (existsSync(join(src, 'dist/script-worker.mjs')) === false &&
      existsSync(join(src, 'src/script-worker.mjs'))) {
    cpSync(join(src, 'src/script-worker.mjs'), join(dest, 'dist/script-worker.mjs'));
  }
}

cpSync(join(repoRoot, 'apps/web/.next/standalone'), join(stage, 'web'), {
  recursive: true
});
const staticSrc = join(repoRoot, 'apps/web/.next/static');
const staticDestCandidates = [
  join(stage, 'web/apps/web/.next/static'),
  join(stage, 'web/.next/static')
];
for (const dest of staticDestCandidates) {
  mkdirSync(dirname(dest), { recursive: true });
}
if (existsSync(join(stage, 'web/apps/web'))) {
  cpSync(staticSrc, join(stage, 'web/apps/web/.next/static'), { recursive: true });
} else {
  cpSync(staticSrc, join(stage, 'web/.next/static'), { recursive: true });
}

// Fresh package graph (do not reuse monorepo lockfile — workspace paths won't match)
writeFileSync(
  join(stage, 'package.json'),
  JSON.stringify(
    {
      name: 'mockora-desktop-runtime',
      private: true,
      type: 'module',
      workspaces: ['api', 'packages/*']
    },
    null,
    2
  )
);

const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
console.log('Installing production deps into resources…');
const install = spawnSync(
  npmCmd,
  ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
  { cwd: stage, stdio: 'inherit', env: process.env, shell: isWin }
);
if (install.status !== 0) {
  if (install.error) {
    console.error(install.error);
  }
  console.error(`npm install exited with status ${install.status}`);
  if (install.signal) {
    console.error(`signal ${install.signal}`);
  }
  throw new Error('Failed to install staged production dependencies');
}

console.log('Staged resources at', stage);
