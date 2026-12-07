#!/usr/bin/env node
/**
 * CI-6: lay out the web + API server dist for the v* release
 * (mockora-server-v<ver>/), from an already built tree. The workflow zips the
 * directory. Runnable locally after `npm run build`:
 *   node scripts/package-server-dist.mjs [outDir]
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function packageServerDist({ root = repoRoot, outDir = root } = {}) {
  const version = JSON.parse(readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8')).version;
  const name = `mockora-server-v${version}`;
  const out = path.join(outDir, name);
  const need = (p) => {
    const full = path.join(root, p);
    if (!existsSync(full)) throw new Error(`missing ${p} (run npm run build first)`);
    return full;
  };
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(need('apps/web/.next/standalone'), path.join(out, 'web'), { recursive: true });
  cpSync(need('apps/web/.next/static'), path.join(out, 'web/apps/web/.next/static'), { recursive: true });
  if (existsSync(path.join(root, 'apps/web/public'))) {
    cpSync(path.join(root, 'apps/web/public'), path.join(out, 'web/apps/web/public'), { recursive: true });
  }
  cpSync(need('apps/api/dist'), path.join(out, 'api/dist'), { recursive: true });
  cpSync(need('apps/api/package.json'), path.join(out, 'api/package.json'));
  for (const p of ['shared', 'runtime', 'cli']) {
    cpSync(need(`packages/${p}/dist`), path.join(out, `packages/${p}/dist`), { recursive: true });
    cpSync(need(`packages/${p}/package.json`), path.join(out, `packages/${p}/package.json`));
  }
  return { name, out, version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { out } = packageServerDist({ outDir: path.resolve(process.argv[2] || '.') });
  console.log(out);
}
