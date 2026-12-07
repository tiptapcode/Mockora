#!/usr/bin/env node
/**
 * Post-package layout smoke (no GUI). Verifies staged Electron resources exist.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const release = path.join(desktopRoot, 'release');
const resources = path.join(desktopRoot, 'resources');

function mustExist(p, label = p) {
  if (!existsSync(p)) throw new Error(`missing ${label}`);
}

mustExist(path.join(resources, 'api'), 'resources/api');
mustExist(path.join(resources, 'web'), 'resources/web');
mustExist(path.join(desktopRoot, 'dist', 'main.js'), 'dist/main.js');

if (existsSync(release)) {
  const entries = readdirSync(release);
  console.log('release entries:', entries.slice(0, 20).join(', ') || '(empty)');
  // linux dir target produces linux-unpacked or similar
  const unpacked = entries.find((e) => e.includes('unpacked') || e === 'linux-unpacked');
  if (unpacked) {
    const app = path.join(release, unpacked);
    mustExist(app, unpacked);
    console.log('unpacked size hint:', statSync(app).isDirectory() ? 'dir' : 'file');
  }
}

console.log('desktop layout smoke ok');
