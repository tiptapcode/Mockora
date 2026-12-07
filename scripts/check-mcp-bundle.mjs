#!/usr/bin/env node
/**
 * MCP spec §10 / M-T22: the published @mockora/mcp bundle must not import any
 * internal @mockora/* package at runtime (they are bundled in), and its
 * manifest must not depend on one. Exits 1 with the offending lines.
 *
 *   node scripts/check-mcp-bundle.mjs [packages/mcp]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = path.resolve(process.argv[2] ?? path.join(root, 'packages/mcp'));
const dist = path.join(pkgDir, 'dist');

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](@mockora\/[^"']+)["']/gm;

export function findInternalImports(source) {
  const hits = [];
  for (const m of source.matchAll(IMPORT)) hits.push(m[1]);
  return hits;
}

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(c|m)?js$/.test(name) ? [p] : [];
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = [];
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    console.error(`check-mcp-bundle: no package.json in ${pkgDir}`);
    process.exit(1);
  }
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const dep of Object.keys(pkg[field] ?? {})) {
      if (dep.startsWith('@mockora/')) problems.push(`package.json ${field} has ${dep}`);
    }
  }
  let list = [];
  try {
    list = files(dist);
  } catch {
    problems.push(`no build output in ${dist} (run npm run build -w @mockora/mcp)`);
  }
  if (!list.length && !problems.length) problems.push(`no .js files in ${dist}`);
  for (const file of list) {
    for (const spec of findInternalImports(readFileSync(file, 'utf8'))) {
      problems.push(`${path.relative(root, file)} imports ${spec} at runtime`);
    }
  }
  const entry = pkg.bin && Object.values(pkg.bin)[0];
  if (entry && !readFileSync(path.join(pkgDir, entry), 'utf8').startsWith('#!/usr/bin/env node')) {
    problems.push(`${entry} has no node shebang`);
  }
  if (problems.length) {
    console.error(`check-mcp-bundle: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-mcp-bundle: ok (${list.length} file(s), no @mockora/* runtime imports)`);
}
