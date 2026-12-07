#!/usr/bin/env node
/**
 * §10 release script tests (X33, X34, RL-1..RL-6) in throwaway fixture repos
 * with a local bare "origin". Offline: the fixture's .npmrc points npm at an
 * unreachable registry, so any accidental registry lookup fails loudly.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { bumpManifest, RELEASE_MANIFESTS } from './release-bump.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release.sh');
const temps = [];

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const manifests = {
  'package.json': { name: 'fixture-root', private: true, version: '0.1.0', workspaces: ['apps/*', 'packages/*'] },
  'apps/desktop/package.json': { name: '@mockora/desktop', version: '0.1.0', private: true },
  'apps/api/package.json': {
    name: '@mockora/api',
    version: '0.1.0',
    private: true,
    dependencies: { '@mockora/runtime': '0.1.0', '@mockora/shared': '0.1.0' }
  },
  'apps/web/package.json': {
    name: '@mockora/web',
    version: '0.1.0',
    private: true,
    dependencies: { '@mockora/shared': '0.1.0' }
  },
  'packages/shared/package.json': { name: '@mockora/shared', version: '0.1.0' },
  'packages/runtime/package.json': {
    name: '@mockora/runtime',
    version: '0.1.0',
    dependencies: { '@mockora/shared': '0.1.0' }
  },
  'packages/cli/package.json': {
    name: '@mockora/cli',
    version: '0.1.0',
    dependencies: { '@mockora/runtime': '0.1.0' }
  },
  'packages/mcp/package.json': {
    name: '@mockora/mcp',
    version: '0.1.0',
    devDependencies: { '@mockora/shared': '0.1.0' },
    mockora: { pluginPinMajor: 1 }
  }
};

function npmEnv() {
  const env = { ...process.env, npm_config_registry: 'http://127.0.0.1:9/', npm_config_fetch_retries: '0' };
  for (const k of Object.keys(env)) if (k.startsWith('npm_config_') && !['npm_config_registry', 'npm_config_fetch_retries'].includes(k)) delete env[k];
  return env;
}

/** A fresh repo shaped like Mockora (RL-2 manifests), pushed to a bare origin. */
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mockora-release-'));
  temps.push(dir);
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '--quiet', '--bare', '-b', 'main', origin);
  mkdirSync(work);
  git(work, 'init', '--quiet', '-b', 'main');
  git(work, 'config', 'user.name', 'Release Test');
  git(work, 'config', 'user.email', 'release-test@example.invalid');
  git(work, 'config', 'commit.gpgsign', 'false');
  git(work, 'config', 'tag.gpgsign', 'false');
  for (const [rel, pkg] of Object.entries(manifests)) {
    mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    writeFileSync(path.join(work, rel), `${JSON.stringify(pkg, null, 2)}\n`);
  }
  writeFileSync(path.join(work, '.npmrc'), 'registry=http://127.0.0.1:9/\nfetch-retries=0\naudit=false\nfund=false\n');
  writeFileSync(path.join(work, '.gitignore'), 'node_modules\n');
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], { cwd: work, env: npmEnv(), stdio: 'ignore' });
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '--quiet', 'origin', 'main');
  return { work, origin };
}

function release(cwd, ...args) {
  // the fixture has no sources to bundle: release.sh's MCP build is covered by CI
  const r = spawnSync('bash', [SCRIPT, ...args], { cwd, env: { ...npmEnv(), MOCKORA_RELEASE_SKIP_MCP_BUILD: '1' }, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const readPkg = (work, rel) => JSON.parse(readFileSync(path.join(work, rel), 'utf8'));

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('release-bump (RL-2 / RL-3)', () => {
  it('bumps version and @mockora/* pins, keeps prefixes, never touches electron', () => {
    const next = bumpManifest(
      {
        version: '0.1.0',
        dependencies: { '@mockora/shared': '^0.1.0', express: '^5.0.0', '@mockora/x': 'workspace:*' },
        devDependencies: { electron: '37.10.3', '@mockora/runtime': '0.1.0' }
      },
      '1.2.3'
    );
    assert.equal(next.version, '1.2.3');
    assert.deepEqual(next.dependencies, { '@mockora/shared': '^1.2.3', express: '^5.0.0', '@mockora/x': 'workspace:*' });
    assert.deepEqual(next.devDependencies, { electron: '37.10.3', '@mockora/runtime': '1.2.3' });
  });

  it('covers the manifests named in RL-2', () => {
    assert.deepEqual(RELEASE_MANIFESTS, Object.keys(manifests));
  });
});

describe('scripts/release.sh', () => {
  it('P0 control: bumping only `version` breaks the lockfile (the observed E404 class)', () => {
    const { work } = fixture();
    for (const rel of Object.keys(manifests)) {
      const pkg = readPkg(work, rel);
      pkg.version = '0.2.0';
      writeFileSync(path.join(work, rel), `${JSON.stringify(pkg, null, 2)}\n`);
    }
    const r = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], { cwd: work, env: npmEnv(), encoding: 'utf8' });
    assert.notEqual(r.status, 0, 'unbumped @mockora/* pins send npm to the registry');
  });

  it('X33: dry run with internal deps: npm ci passes after the bump, then everything is undone', () => {
    const { work } = fixture();
    const head = git(work, 'rev-parse', 'HEAD');
    const r = release(work, '0.2.0', '--dry-run');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /npm ci passed/);
    assert.match(r.out, /would commit 'chore: release v0\.2\.0', tag v0\.2\.0/);
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(git(work, 'status', '--porcelain'), '');
    assert.equal(git(work, 'tag', '--list'), '');
  });

  it('RL-2 / RL-4 / RL-6: --skip-push commits, tags (annotated) and leaves origin alone', () => {
    const { work, origin } = fixture();
    const originHead = git(origin, 'rev-parse', 'main');
    const r = release(work, '0.3.0', '--skip-push', '--with-web', '--with-libs');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /git push --atomic origin HEAD v0\.3\.0 web-v0\.3\.0 libs-v0\.3\.0/);
    assert.equal(git(work, 'log', '-1', '--format=%s'), 'chore: release v0.3.0');
    for (const tag of ['v0.3.0', 'web-v0.3.0', 'libs-v0.3.0']) {
      assert.equal(git(work, 'cat-file', '-t', tag), 'tag', `${tag} is annotated`);
    }
    for (const rel of Object.keys(manifests)) {
      const pkg = readPkg(work, rel);
      assert.equal(pkg.version, '0.3.0', rel);
      for (const spec of Object.values(pkg.dependencies ?? {})) assert.equal(spec, '0.3.0', rel);
    }
    const lock = JSON.parse(readFileSync(path.join(work, 'package-lock.json'), 'utf8'));
    assert.equal(lock.version, '0.3.0');
    assert.equal(lock.packages['packages/runtime'].version, '0.3.0');
    assert.equal(git(work, 'status', '--porcelain'), '');
    assert.equal(git(origin, 'rev-parse', 'main'), originHead, 'nothing pushed');
    assert.equal(git(origin, 'tag', '--list'), '');
  });

  it('MCP §10: --with-mcp tags mcp-v<version> and refuses a major that breaks the plugin pin', () => {
    const { work } = fixture();
    let r = release(work, '2.0.0', '--skip-push', '--with-mcp');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /plugin pin \^1/);
    assert.equal(git(work, 'tag', '--list'), '');
    assert.equal(git(work, 'status', '--porcelain'), '');
    r = release(work, '0.9.0', '--skip-push', '--with-mcp');
    assert.notEqual(r.code, 0, 'a 0.x release would not satisfy @mockora/mcp@^1 either');
    r = release(work, '1.0.0', '--skip-push', '--with-mcp');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /git push --atomic origin HEAD v1\.0\.0 mcp-v1\.0\.0/);
    assert.equal(readPkg(work, 'packages/mcp/package.json').version, '1.0.0');
    assert.equal(readPkg(work, 'packages/mcp/package.json').devDependencies['@mockora/shared'], '1.0.0');
    r = release(work, '1.0.1', '--skip-push', '--desktop-only', '--with-mcp');
    assert.notEqual(r.code, 0);
  });

  it('pushes commit and tags atomically to the remote (local bare repo)', () => {
    const { work, origin } = fixture();
    const r = release(work, '1.0.0');
    assert.equal(r.code, 0, r.out);
    assert.equal(git(origin, 'rev-parse', 'main'), git(work, 'rev-parse', 'HEAD'));
    assert.equal(git(origin, 'tag', '--list'), 'v1.0.0');
  });

  it('X34: an existing tag (local or on origin) fails before committing', () => {
    const { work, origin } = fixture();
    const head = git(work, 'rev-parse', 'HEAD');
    git(work, 'tag', 'v0.4.0');
    let r = release(work, '0.4.0', '--skip-push');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /tag v0\.4\.0 already exists locally/);
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(git(work, 'status', '--porcelain'), '');
    git(work, 'push', '--quiet', 'origin', 'v0.4.0');
    git(work, 'tag', '-d', 'v0.4.0');
    r = release(work, '0.4.0', '--skip-push');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /tag v0\.4\.0 already exists on origin/);
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(readPkg(work, 'package.json').version, '0.1.0');
    assert.ok(git(origin, 'tag', '--list').includes('v0.4.0'));
  });

  it('RL-1: refuses bad semver, a dirty tree, another branch, or a stale main', () => {
    const { work, origin } = fixture();
    assert.match(release(work, '1.2').out, /not a semver version/);
    writeFileSync(path.join(work, 'dirty.txt'), 'x');
    assert.match(release(work, '1.2.0', '--dry-run').out, /working tree is not clean/);
    rmSync(path.join(work, 'dirty.txt'));
    git(work, 'checkout', '--quiet', '-b', 'feature');
    assert.match(release(work, '1.2.0', '--dry-run').out, /releases are cut from main/);
    git(work, 'checkout', '--quiet', 'main');
    // someone else pushed to origin/main
    const other = path.join(path.dirname(work), 'other');
    git(path.dirname(work), 'clone', '--quiet', origin, other);
    git(other, 'config', 'user.name', 'x');
    git(other, 'config', 'user.email', 'x@example.invalid');
    git(other, 'commit', '--quiet', '--allow-empty', '-m', 'upstream');
    git(other, 'push', '--quiet', 'origin', 'main');
    assert.match(release(work, '1.2.0', '--dry-run').out, /not up to date with origin\/main/);
    assert.match(release(work, '1.2.0', '--desktop-only', '--with-web').out, /cannot be combined/);
  });

  it('RL-5: a failure after the bump rolls everything back', () => {
    const { work } = fixture();
    // a @mockora/* pin that is not a workspace: the lockfile refresh must fail
    const api = readPkg(work, 'apps/api/package.json');
    api.dependencies['@mockora/ghost'] = '0.1.0';
    writeFileSync(path.join(work, 'apps/api/package.json'), `${JSON.stringify(api, null, 2)}\n`);
    git(work, 'commit', '--quiet', '-am', 'ghost dep');
    git(work, 'push', '--quiet', 'origin', 'main');
    const head = git(work, 'rev-parse', 'HEAD');
    const r = release(work, '0.5.0', '--skip-push');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /rolling back/);
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(git(work, 'status', '--porcelain'), '');
    assert.equal(git(work, 'tag', '--list'), '');
    assert.equal(readPkg(work, 'package.json').version, '0.1.0');
  });
});

describe('CI-1 / CI-2: release-desktop preflight', async () => {
  const { checkReleaseTag } = await import('./check-release-tag.mjs');
  it('a matching v* tag passes', () => {
    assert.equal(checkReleaseTag({ refType: 'tag', refName: 'v1.2.3', desktopVersion: '1.2.3' }).ok, true);
  });
  it('a mismatched tag fails and names both', () => {
    const r = checkReleaseTag({ refType: 'tag', refName: 'v1.2.4', desktopVersion: '1.2.3' });
    assert.equal(r.ok, false);
    assert.match(r.message, /v1\.2\.4 does not match apps\/desktop version 1\.2\.3/);
  });
  it('workflow_dispatch on a branch fails early with a clear message', () => {
    const r = checkReleaseTag({ refType: 'branch', refName: 'main', desktopVersion: '1.2.3' });
    assert.equal(r.ok, false);
    assert.match(r.message, /must run on a v\* tag/);
  });
});
