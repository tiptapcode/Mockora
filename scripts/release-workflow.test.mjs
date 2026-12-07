#!/usr/bin/env node
/**
 * §10 release workflow checks (CI-3..CI-8). The workflows only run on a tag,
 * so these assert their shape on every PR instead.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
// js-yaml comes with eslint; used here only to parse the workflow files
const yaml = require('js-yaml');

const read = (p) => readFileSync(path.join(root, p), 'utf8');
const desktopText = read('.github/workflows/release-desktop.yml');
const desktop = yaml.load(desktopText);
const webText = read('.github/workflows/release-web.yml');
const desktopPkg = JSON.parse(read('apps/desktop/package.json'));
const lock = JSON.parse(read('package-lock.json'));

const steps = (job) => desktop.jobs[job].steps;
const runs = (job) => steps(job).map((s) => s.run ?? '').join('\n');

describe('release workflow (CI-3..CI-8)', () => {
  it('parses as YAML and keeps the v* trigger', () => {
    assert.ok(desktop.on.push.tags.includes('v*'));
    assert.ok(yaml.load(webText));
  });

  it('CI-3: macOS packages both arm64 and x64 and maps signing secrets', () => {
    assert.match(desktopPkg.scripts['package:mac'], /--arm64/);
    assert.match(desktopPkg.scripts['package:mac'], /--x64/);
    const env = desktop.jobs['build-macos'].env;
    for (const k of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
      assert.ok(env[k], `${k} mapped for electron-builder`);
    }
    assert.match(runs('build-macos'), /\.arm64\.dmg/);
    assert.match(runs('build-macos'), /\.x64\.dmg/);
  });

  it('CI-4: dmg-license comes from the lockfile, not `npm i` in CI', () => {
    assert.doesNotMatch(desktopText, /npm i(nstall)? dmg-license/);
    assert.ok(desktopPkg.optionalDependencies?.['dmg-license'], 'declared (darwin-only, optional)');
    const entry = lock.packages['node_modules/dmg-license'];
    assert.ok(entry, 'dmg-license is in package-lock.json');
    assert.equal(entry.optional, true);
    assert.deepEqual(entry.os, ['darwin']);
  });

  it('CI-5: SHA256SUMS is generated once, in the publish job, after the downloads', () => {
    const jobsWithSums = Object.entries(desktop.jobs)
      .filter(([, j]) => (j.steps ?? []).some((s) => /SHA256SUMS/.test(s.run ?? '')))
      .map(([name]) => name);
    assert.deepEqual(jobsWithSums, ['publish-github-release']);
    const names = steps('publish-github-release').map((s) => s.name ?? s.uses);
    assert.match(runs('publish-github-release'), /release-checksums\.mjs release-files/);
    const download = names.findIndex((n) => /download-artifact/.test(n));
    const sums = names.indexOf('Generate SHA256SUMS');
    const publish = names.indexOf('Publish release');
    assert.ok(download >= 0 && download < sums && sums < publish, names.join(' | '));
  });

  it('CI-6: the web dist zip is built in the v* workflow and published with the rest', () => {
    assert.ok(desktop.jobs['build-web'], 'build-web job');
    assert.ok(desktop.jobs['publish-github-release'].needs.includes('build-web'));
    assert.match(runs('publish-github-release'), /mockora-server-v\*\.zip/);
    assert.match(runs('build-web'), /package-server-dist\.mjs/);
    assert.match(webText, /CI-6/);
  });

  it('CI-8: appx is optional and only built with signing secrets', () => {
    const appx = steps('build-windows').find((s) => /appx/i.test(s.name ?? ''));
    assert.ok(appx, 'appx step');
    assert.match(appx.if, /WIN_CSC_LINK != ''/);
    assert.match(appx.if, /APPX_PUBLISHER != ''/);
    // a step's `if` is evaluated before the step's own env exists, so the
    // variables it tests must come from the job (or workflow) env
    const jobEnv = desktop.jobs['build-windows'].env ?? {};
    for (const v of ['WIN_CSC_LINK', 'APPX_PUBLISHER']) {
      assert.ok(v in jobEnv, `${v} is defined in the build-windows job env`);
      assert.ok(!(v in (appx.env ?? {})), `${v} is not (only) a step env`);
    }
    assert.ok(desktopPkg.scripts['package:appx']);
    assert.match(read('docs/RELEASE.md'), /appx/);
  });

  it('every env.X a step `if` tests is defined at job or workflow level', () => {
    for (const [name, job] of Object.entries(desktop.jobs)) {
      for (const step of job.steps ?? []) {
        if (typeof step.if !== 'string') continue;
        for (const [, v] of step.if.matchAll(/\benv\.([A-Z0-9_]+)/g)) {
          assert.ok(
            v in (job.env ?? {}) || v in (desktop.env ?? {}),
            `${name} / ${step.name ?? step.run}: env.${v} is not visible to the step's if`
          );
        }
      }
    }
  });

  it('every release npm ci retries (Electron needed) or skips the Electron download', () => {
    const workflows = {
      'release-desktop.yml': desktop,
      'release-libs.yml': yaml.load(read('.github/workflows/release-libs.yml')),
      'release-web.yml': yaml.load(webText)
    };
    let seen = 0;
    for (const [file, wf] of Object.entries(workflows)) {
      for (const [name, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps ?? []) {
          if (!/\bnpm ci\b/.test(step.run ?? '')) continue;
          seen += 1;
          const skip = String({ ...wf.env, ...job.env, ...step.env }.ELECTRON_SKIP_BINARY_DOWNLOAD ?? '') === '1';
          const retry = /npm ci \|\| \(sleep \d+ && npm ci\)/.test(step.run);
          assert.ok(skip || retry, `${file} / ${name}: npm ci neither skips nor retries the Electron download`);
          if (/^build-(linux|linux-snap|macos|windows)$/.test(name)) assert.ok(retry && !skip, `${name} packages Electron: retry, don't skip`);
          if (name === 'build-web') assert.ok(skip, 'build-web never needs Electron');
        }
      }
    }
    assert.ok(seen >= 6, `found ${seen} npm ci steps`);
    for (const f of ['Dockerfile', 'Dockerfile.api', 'Dockerfile.web']) {
      assert.match(read(f), /ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1\nRUN npm ci/, `${f} skips the Electron download`);
    }
  });
});

describe('MCP release workflow (MCP spec §10)', () => {
  const text = read('.github/workflows/release-mcp.yml');
  const wf = yaml.load(text);
  const steps = wf.jobs.publish.steps;
  const runIndex = (rx) => steps.findIndex((s) => rx.test(s.run ?? ''));

  it('runs on mcp-v* tags; OIDC only on the publish job, in the npm-release environment (L1)', () => {
    assert.ok(wf.on.push.tags.includes('mcp-v*'));
    assert.equal(wf.permissions['id-token'], undefined, 'no workflow-wide id-token');
    assert.equal(wf.permissions.contents, 'read');
    assert.equal(wf.jobs.publish.permissions['id-token'], 'write');
    assert.equal(wf.jobs.publish.environment, 'npm-release');
  });

  it('every action is pinned to a commit SHA (L1)', () => {
    const uses = steps.filter((s) => s.uses).map((s) => s.uses);
    assert.ok(uses.length >= 2);
    for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
  });

  it('refuses a tag that is not on main, before building (L1)', () => {
    const onMain = runIndex(/merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
    const install = runIndex(/^npm ci$/);
    assert.ok(onMain >= 0 && onMain < install, `${onMain} ${install}`);
    assert.equal(steps[0].with['fetch-depth'], 0);
  });

  it('publishes with npm trusted publishing (npm >= 11.5.1) and keeps NPM_TOKEN as a fallback (L1)', () => {
    const npmUp = steps.find((s) => /npm install -g npm@(\d+)\.(\d+)\.(\d+)/.test(s.run ?? ''));
    assert.ok(npmUp, 'npm upgraded');
    const [, maj, min] = /npm@(\d+)\.(\d+)\.(\d+)/.exec(npmUp.run);
    assert.ok(Number(maj) > 11 || (Number(maj) === 11 && Number(min) >= 5), npmUp.run);
    assert.ok(runIndex(/npm install -g npm@/) < runIndex(/npm publish/));
  });

  it('checks the bundle and runs the tests before publishing with provenance', () => {
    const check = runIndex(/check-mcp-bundle\.mjs/);
    const tests = runIndex(/npm run test -w @mockora\/mcp/);
    const publish = runIndex(/npm publish -w @mockora\/mcp --provenance/);
    assert.ok(check >= 0 && tests > check && publish > tests, `${check} ${tests} ${publish}`);
    assert.match(text, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  });

  it('@mockora/mcp is publishable: public, provenance, bin, plugin pin major', () => {
    const pkg = JSON.parse(read('packages/mcp/package.json'));
    assert.notEqual(pkg.private, true);
    assert.equal(pkg.publishConfig.access, 'public');
    assert.equal(pkg.publishConfig.provenance, true);
    assert.equal(pkg.bin['mockora-mcp'], 'dist/index.js');
    assert.equal(pkg.mockora.pluginPinMajor, 1);
    assert.equal(pkg.license, 'MIT');
    assert.ok(pkg.files.includes('LICENSE'));
    for (const dep of Object.keys(pkg.dependencies ?? {})) assert.ok(!dep.startsWith('@mockora/'), dep);
  });
});
