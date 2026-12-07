#!/usr/bin/env node
/**
 * CI-5: write SHA256SUMS (sha256sum format) for every file in a directory,
 * then verify it. Used by the release publish job; runnable locally:
 *   node scripts/release-checksums.mjs release-files
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SUMS_FILE = 'SHA256SUMS';

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function writeChecksums(dir) {
  const files = readdirSync(dir)
    .filter((f) => f !== SUMS_FILE && statSync(path.join(dir, f)).isFile())
    .sort();
  if (!files.length) throw new Error(`no release files in ${dir}`);
  const text = files.map((f) => `${sha256(path.join(dir, f))}  ${f}`).join('\n') + '\n';
  writeFileSync(path.join(dir, SUMS_FILE), text);
  return files;
}

/** Returns the names whose hash does not match (empty when all match). */
export function verifyChecksums(dir) {
  const lines = readFileSync(path.join(dir, SUMS_FILE), 'utf8').trim().split('\n');
  return lines
    .map((l) => l.match(/^([0-9a-f]{64}) {2}(.+)$/))
    .filter((m) => !m || sha256(path.join(dir, m[2])) !== m[1])
    .map((m) => (m ? m[2] : '(malformed line)'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = path.resolve(process.argv[2] || 'release-files');
  const files = writeChecksums(dir);
  const bad = verifyChecksums(dir);
  if (bad.length) {
    console.error(`SHA256SUMS mismatch: ${bad.join(', ')}`);
    process.exit(1);
  }
  console.log(readFileSync(path.join(dir, SUMS_FILE), 'utf8').trimEnd());
  console.log(`SHA256SUMS: ${files.length} files`);
}
