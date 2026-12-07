#!/usr/bin/env node
/** §9 dev infra (DV-2..DV-6): env resolution and port checks, no Docker needed. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEV_PG_PASSWORD_VAR,
  DevEnvError,
  composeHostProblem,
  ensureDevPassword,
  generateDevPassword,
  parseEnvFile,
  portInUse,
  resolveDevEnv
} from './lib/dev-env.mjs';

describe('dev env (DV-3..DV-6)', () => {
  it('DV-3: parses .env (comments, quotes, export, inline comments)', () => {
    const env = parseEnvFile(
      [
        '# comment',
        'A=1',
        'export B="two words"',
        "C='raw $x'",
        'D=value # trailing',
        'EMPTY=',
        'not a line'
      ].join('\n')
    );
    assert.deepEqual(env, { A: '1', B: 'two words', C: 'raw $x', D: 'value', EMPTY: '' });
  });

  it('DV-4: postgres mode uses the generated dev password from .env on localhost', () => {
    const generated = generateDevPassword();
    const env = resolveDevEnv('postgres', { shell: {}, file: { [DEV_PG_PASSWORD_VAR]: generated } });
    assert.equal(env.DATABASE_URL, `postgres://mockora:${generated}@localhost:5432/mockora`);
    assert.equal(env.REDIS_URL, 'redis://localhost:6379');
    const odd = `${generateDevPassword().slice(0, 8)}@/`;
    const custom = resolveDevEnv('postgres', {
      shell: {},
      file: { [DEV_PG_PASSWORD_VAR]: odd, POSTGRES_PORT: '15432', REDIS_PORT: '16379' }
    });
    assert.equal(custom.DATABASE_URL, `postgres://mockora:${encodeURIComponent(odd)}@localhost:15432/mockora`);
    assert.equal(custom.REDIS_URL, 'redis://localhost:16379');
  });

  it('DV-4: postgres mode has no built-in password; it fails clearly when none is set', () => {
    assert.throws(
      () => resolveDevEnv('postgres', { shell: {}, file: {} }),
      (err) => err instanceof DevEnvError && err.message.includes(DEV_PG_PASSWORD_VAR)
    );
    // An explicit DATABASE_URL needs no dev password.
    const env = resolveDevEnv('postgres', { shell: { DATABASE_URL: 'postgres://127.0.0.1:6000/x' }, file: {} });
    assert.equal(env.DATABASE_URL, 'postgres://127.0.0.1:6000/x');
  });

  it('DV-4: ensureDevPassword generates a random password into .env once, then reuses it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mockora-devpw-'));
    try {
      const ignored = () => true;
      const first = ensureDevPassword(dir, { isIgnored: ignored });
      assert.equal(first.created, true);
      assert.match(first.password, /^[0-9a-f]{48}$/);
      assert.equal(statSync(path.join(dir, '.env')).mode & 0o777, 0o600);
      const again = ensureDevPassword(dir, { isIgnored: ignored });
      assert.deepEqual(again, { password: first.password, created: false });
      assert.notEqual(ensureDevPassword(mkdtempSync(path.join(dir, 'b-')), { isIgnored: ignored }).password, first.password);

      // Appends to an existing .env without touching other keys.
      const other = mkdtempSync(path.join(dir, 'c-'));
      writeFileSync(path.join(other, '.env'), 'KEEP=1');
      const added = ensureDevPassword(other, { isIgnored: ignored });
      const text = readFileSync(path.join(other, '.env'), 'utf8');
      assert.match(text, /^KEEP=1\n/);
      assert.equal(parseEnvFile(text)[DEV_PG_PASSWORD_VAR], added.password);

      // Refuses to write a password into a .env that git would commit.
      const tracked = mkdtempSync(path.join(dir, 'd-'));
      assert.throws(
        () => ensureDevPassword(tracked, { isIgnored: () => false }),
        (err) => err instanceof DevEnvError && /not git-ignored/.test(err.message)
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shell variables win over .env', () => {
    const env = resolveDevEnv('postgres', {
      shell: { DATABASE_URL: 'postgres://127.0.0.1:6000/x' },
      file: { DATABASE_URL: 'postgres://localhost:5432/y' }
    });
    assert.equal(env.DATABASE_URL, 'postgres://127.0.0.1:6000/x');
  });

  it('DV-5: compose-network hostnames are rejected on the host with a pointer to .env.example', () => {
    assert.throws(
      () => resolveDevEnv('postgres', { shell: {}, file: { REDIS_URL: 'redis://redis:6379', [DEV_PG_PASSWORD_VAR]: generateDevPassword() } }),
      (err) => err instanceof DevEnvError && /only resolves inside the compose network/.test(err.message)
    );
    assert.match(composeHostProblem('DATABASE_URL', 'postgres://postgres:5432/m'), /localhost/);
    assert.equal(composeHostProblem('DATABASE_URL', 'postgres://localhost:5432/m'), null);
  });

  it('DV-6: desktop and file modes drop DATABASE_URL and REDIS_URL', () => {
    const shell = { DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://localhost:6379', KEEP: '1' };
    const desktop = resolveDevEnv('desktop', { shell, file: {} });
    assert.equal(desktop.DATABASE_URL, undefined);
    assert.equal(desktop.REDIS_URL, undefined);
    assert.equal(desktop.MOCKORA_MODE, 'desktop');
    assert.equal(desktop.KEEP, '1');
    const file = resolveDevEnv('file', { shell, file: { MOCKORA_MODE: 'server' } });
    assert.equal(file.DATABASE_URL, undefined);
    assert.equal(file.REDIS_URL, undefined);
    assert.equal(file.MOCKORA_MODE, undefined);
  });

  it('DV-2: detects a busy port', async () => {
    const srv = createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    assert.equal(await portInUse(port), true);
    await new Promise((r) => srv.close(r));
    assert.equal(await portInUse(port), false);
  });
});
