#!/usr/bin/env node
/** Dry runs of the release helpers used by release-desktop.yml (CI-5, CI-6). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { SUMS_FILE, verifyChecksums, writeChecksums } from './release-checksums.mjs';
import { packageServerDist } from './package-server-dist.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const temps = [];
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'mockora-rel-'));
  temps.push(d);
  return d;
};
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('CI-5: SHA256SUMS', () => {
  it('lists every artifact once, in sha256sum format, and verifies', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'mockora.setup.1.0.0.arm64.dmg'), 'dmg-a');
    writeFileSync(path.join(dir, 'mockora.setup.1.0.0.x64.dmg'), 'dmg-x');
    writeFileSync(path.join(dir, 'mockora-server-v1.0.0.zip'), 'zip');
    const files = writeChecksums(dir);
    assert.equal(files.length, 3);
    const lines = readFileSync(path.join(dir, SUMS_FILE), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    const expected = createHash('sha256').update('zip').digest('hex');
    assert.ok(lines.includes(`${expected}  mockora-server-v1.0.0.zip`));
    assert.deepEqual(verifyChecksums(dir), []);
    // re-running does not list SHA256SUMS itself
    writeChecksums(dir);
    assert.doesNotMatch(readFileSync(path.join(dir, SUMS_FILE), 'utf8'), /SHA256SUMS/);
    // a changed artifact is caught
    writeFileSync(path.join(dir, 'mockora.setup.1.0.0.x64.dmg'), 'tampered');
    assert.deepEqual(verifyChecksums(dir), ['mockora.setup.1.0.0.x64.dmg']);
  });

  it('the output is accepted by sha256sum -c / shasum -c when available', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'a.bin'), 'a');
    writeChecksums(dir);
    const tool = spawnSync('sha256sum', ['--version']).status === 0 ? ['sha256sum', ['-c', SUMS_FILE]] : ['shasum', ['-a', '256', '-c', SUMS_FILE]];
    const r = spawnSync(tool[0], tool[1], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  });

  it('fails on an empty directory (no silent empty release)', () => {
    assert.throws(() => writeChecksums(tmp()), /no release files/);
  });

  it('CLI exits 0 and prints the sums', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'x.exe'), 'x');
    const r = spawnSync(process.execPath, [path.join(here, 'release-checksums.mjs'), dir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /SHA256SUMS: 1 files/);
  });
});

describe('CI-6: server dist layout', () => {
  function fixture() {
    const root = tmp();
    const put = (p, text = 'x') => {
      mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
      writeFileSync(path.join(root, p), text);
    };
    put('apps/desktop/package.json', JSON.stringify({ version: '9.8.7' }));
    put('apps/web/.next/standalone/apps/web/server.js');
    put('apps/web/.next/static/chunks/a.js');
    put('apps/web/public/favicon.ico');
    put('apps/api/dist/index.js');
    put('apps/api/package.json', '{}');
    for (const p of ['shared', 'runtime', 'cli']) {
      put(`packages/${p}/dist/index.js`);
      put(`packages/${p}/package.json`, '{}');
    }
    return root;
  }

  it('lays out web standalone + static + public, API dist and packages under mockora-server-v<ver>', () => {
    const root = fixture();
    const outDir = tmp();
    const { name, out } = packageServerDist({ root, outDir });
    assert.equal(name, 'mockora-server-v9.8.7');
    for (const p of [
      'web/apps/web/server.js',
      'web/apps/web/.next/static/chunks/a.js',
      'web/apps/web/public/favicon.ico',
      'api/dist/index.js',
      'api/package.json',
      'packages/shared/dist/index.js',
      'packages/runtime/dist/index.js',
      'packages/cli/dist/index.js'
    ]) {
      assert.ok(existsSync(path.join(out, p)), p);
    }
  });

  it('fails clearly when the tree is not built', () => {
    const root = fixture();
    rmSync(path.join(root, 'apps/api/dist'), { recursive: true });
    assert.throws(() => packageServerDist({ root, outDir: tmp() }), /missing apps\/api\/dist/);
  });
});
