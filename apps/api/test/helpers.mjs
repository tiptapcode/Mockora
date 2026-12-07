import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** A fresh admin API key per test run (never a committed literal). */
export function testAdminKey() {
  return `mkr_test_${randomBytes(16).toString('hex')}`;
}

export async function wait(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

export async function json(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body, headers: res.headers };
}

/** POST a JSON body: `postJson(url, headers, body)`. */
export function postJson(url, headers, body) {
  return json(url, { method: 'POST', headers, body: JSON.stringify(body) });
}

/**
 * Spawn a throwaway API with an isolated data dir. File storage unless the
 * caller passes DATABASE_URL / REDIS_URL explicitly in `env` (the ambient
 * shell values are never inherited).
 */
export async function startApi({ port, env = {}, dataDir = mkdtempSync(path.join(tmpdir(), 'mockora-suite-')) }) {
  const childEnv = { ...process.env, PORT: String(port), MOCKORA_DATA_DIR: dataDir, MOCKORA_ROUTE_POLICY_STRICT: '1' };
  delete childEnv.DATABASE_URL;
  delete childEnv.REDIS_URL;
  Object.assign(childEnv, env);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k];
  const child = spawn(process.execPath, [path.join(root, 'apps/api/dist/index.js')], {
    cwd: root,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', (d) => process.stderr.write(d));
  if (process.env.MOCKORA_TEST_VERBOSE) child.stdout.on('data', (d) => process.stderr.write(d));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 75 && !ready; i++) {
    try {
      const h = await fetch(`${base}/api/health`);
      if (h.ok) ready = true;
    } catch {
      await wait(200);
    }
  }
  if (!ready) {
    child.kill('SIGTERM');
    throw new Error('API did not become ready');
  }
  return {
    base,
    dataDir,
    child,
    /** Crash it (no graceful shutdown, no lease release). */
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
    },
    async stop({ keepData = false } = {}) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((r) => child.once('exit', r));
        child.kill('SIGTERM');
        await exited;
      }
      if (!keepData) rmSync(dataDir, { recursive: true, force: true });
    }
  };
}

/** Postgres for the integration tests (docker-compose.test.yml or any PG). */
export const TEST_DATABASE_URL = process.env.MOCKORA_TEST_DATABASE_URL || '';
/** Redis for the multi-instance tests. */
export const TEST_REDIS_URL = process.env.MOCKORA_TEST_REDIS_URL || '';

/**
 * Create a throwaway database on the test server; returns its URL and a drop().
 * Each suite gets its own database so runs never share state.
 */
export async function createTestDatabase(prefix = 'mockora_t') {
  const { default: pg } = await import('pg');
  const name = `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    name,
    async query(sql, params) {
      const c = new pg.Client({ connectionString: url.toString() });
      await c.connect();
      try {
        return await c.query(sql, params);
      } finally {
        await c.end();
      }
    },
    async drop() {
      const a = new pg.Client({ connectionString: TEST_DATABASE_URL });
      await a.connect();
      try {
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await a.end();
      }
    }
  };
}
