#!/usr/bin/env node
/**
 * RL-2 / RL-3: bump the version of every release manifest and the internal
 * @mockora/* dependency pins, keeping any range prefix (^, ~). Never touches
 * any other dependency (electron stays pinned).
 *
 *   node scripts/release-bump.mjs <root> <version>   # prints the files it changed
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const RELEASE_MANIFESTS = [
  'package.json',
  'apps/desktop/package.json',
  'apps/api/package.json',
  'apps/web/package.json',
  'packages/shared/package.json',
  'packages/runtime/package.json',
  'packages/cli/package.json',
  // MCP §10: @mockora/mcp is published with the release version
  'packages/mcp/package.json'
];

export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

export function bumpManifest(pkg, version) {
  const next = { ...pkg, version };
  for (const field of DEP_FIELDS) {
    const deps = pkg[field];
    if (!deps) continue;
    next[field] = Object.fromEntries(
      Object.entries(deps).map(([name, spec]) => {
        if (!name.startsWith('@mockora/')) return [name, spec];
        if (typeof spec !== 'string' || /^(workspace:|file:|link:|\*$)/.test(spec)) return [name, spec];
        const prefix = /^[\^~]/.exec(spec)?.[0] ?? '';
        return [name, `${prefix}${version}`];
      })
    );
  }
  return next;
}

export function bumpAll(root, version) {
  if (!SEMVER.test(version)) throw new Error(`not a semver version: ${version}`);
  const changed = [];
  for (const rel of RELEASE_MANIFESTS) {
    const file = path.join(root, rel);
    if (!existsSync(file)) throw new Error(`missing release manifest ${rel}`);
    const text = readFileSync(file, 'utf8');
    const pkg = JSON.parse(text);
    const next = bumpManifest(pkg, version);
    const indent = /^( +|\t)"/m.exec(text)?.[1] ?? '  ';
    const out = `${JSON.stringify(next, null, indent)}\n`;
    if (out !== text) {
      writeFileSync(file, out);
      changed.push(rel);
    }
  }
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, version] = process.argv.slice(2);
  try {
    for (const f of bumpAll(path.resolve(root), version)) console.log(f);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
