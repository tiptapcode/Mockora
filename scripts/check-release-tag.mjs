#!/usr/bin/env node
/**
 * CI-1 / CI-2: release-desktop.yml preflight. The run must be for a tag
 * (a workflow_dispatch on a branch fails early with a clear message), and
 * the tag must equal v + apps/desktop's version.
 *
 *   node scripts/check-release-tag.mjs            # reads GITHUB_REF / GITHUB_REF_TYPE / GITHUB_REF_NAME
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function checkReleaseTag({ refType, refName, desktopVersion }) {
  if (refType !== 'tag' || !refName) {
    return {
      ok: false,
      message:
        `This workflow publishes a release and must run on a v* tag, not ${refType || 'no ref'} "${refName || ''}". ` +
        'Cut one with: npm run release -- X.Y.Z (or pick the tag in "Run workflow" → "Use workflow from").'
    };
  }
  const expected = `v${desktopVersion}`;
  if (refName !== expected) {
    return {
      ok: false,
      message: `Tag ${refName} does not match apps/desktop version ${desktopVersion} (expected ${expected}).`
    };
  }
  return { ok: true, message: `Tag ${refName} matches apps/desktop ${desktopVersion}.` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const desktopVersion = JSON.parse(
    readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8')
  ).version;
  const ref = process.env.GITHUB_REF || '';
  const refType = process.env.GITHUB_REF_TYPE || (ref.startsWith('refs/tags/') ? 'tag' : 'branch');
  const refName = process.env.GITHUB_REF_NAME || ref.replace(/^refs\/(tags|heads)\//, '');
  const r = checkReleaseTag({ refType, refName, desktopVersion });
  console[r.ok ? 'log' : 'error'](r.ok ? r.message : `::error::${r.message}`);
  process.exit(r.ok ? 0 : 1);
}
