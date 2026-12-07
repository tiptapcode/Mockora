#!/usr/bin/env node
/**
 * Comprehensive HTTP suite for Mockora API (file/desktop mode).
 * Spawns a throwaway API process with an isolated data dir.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = 4198;
const KEY = `mkr_test_${randomBytes(16).toString('hex')}`;
const base = `http://127.0.0.1:${PORT}`;
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

async function wait(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function json(url, init) {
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

describe('API HTTP suite (file mode)', () => {
  let child;
  let dataDir;

  before(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'mockora-suite-'));
    child = spawn(
      process.execPath,
      [path.join(root, 'apps/api/dist/index.js')],
      {
        cwd: root,
        env: {
          ...process.env,
          PORT: String(PORT),
          MOCKORA_MODE: 'desktop',
          MOCKORA_DATA_DIR: dataDir,
          MOCKORA_ADMIN_API_KEY: KEY
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    child.stderr.on('data', (d) => process.stderr.write(d));

    let ready = false;
    for (let i = 0; i < 50 && !ready; i++) {
      try {
        const h = await fetch(`${base}/api/health`);
        if (h.ok) ready = true;
      } catch {
        await wait(200);
      }
    }
    if (!ready) {
      child.kill('SIGTERM');
      throw new Error('API did not become ready for suite');
    }
  });

  after(async () => {
    child?.kill('SIGTERM');
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it('health reports file control plane', async () => {
    const r = await json(`${base}/api/health`);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.mode, 'file');
  });

  it('requires auth when admin key is configured', async () => {
    const r = await json(`${base}/api/environments`);
    assert.equal(r.status, 401);
  });

  it('lists bootstrap org/workspace without environments', async () => {
    const r = await json(`${base}/api/environments`, { headers: auth });
    assert.equal(r.status, 200);
    assert.ok(r.body.organizations.length >= 1);
    assert.ok(r.body.workspaces.length >= 1);
    assert.equal(r.body.environments.length, 0);
  });

  it('creates organization and workspace', async () => {
    let r = await json(`${base}/api/organizations`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Suite Org' })
    });
    assert.equal(r.status, 201);
    const orgId = r.body.id;

    r = await json(`${base}/api/workspaces`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        organizationId: orgId,
        name: 'Suite WS',
        department: 'qa'
      })
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.name, 'Suite WS');

    r = await json(`${base}/api/environments?workspaceId=${r.body.id}`, {
      headers: auth
    });
    assert.equal(r.status, 200);
    // workspace create does not auto-seed an environment
    assert.equal(r.body.environments.length, 0);
  });

  it('creates environment, upserts route, searches routes', async () => {
    const list = await json(`${base}/api/environments`, { headers: auth });
    const wsId = list.body.workspaces[0].id;

    let r = await json(`${base}/api/environments`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Suite API', workspaceId: wsId })
    });
    assert.equal(r.status, 201);
    const envId = r.body.id;

    r = await json(`${base}/api/environments/${envId}/routes`, {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${r.body.version}"` },
      body: JSON.stringify({
        method: 'GET',
        path: '/suite-ping',
        documentation: 'suite route',
        responses: [
          {
            label: 'pong',
            enabled: true,
            statusCode: 200,
            headers: [{ key: 'Content-Type', value: 'application/json' }],
            body: '{"pong":true}',
            latencyMs: 0,
            isDefault: true,
            rules: [],
            rulesOperator: 'OR',
            mode: 'static'
          }
        ]
      })
    });
    assert.equal(r.status, 201);
    assert.ok(r.body.routes.some((route) => route.path === '/suite-ping'));

    r = await json(`${base}/api/routes/search?q=suite-ping`, { headers: auth });
    assert.equal(r.status, 200);
    assert.ok(r.body.routes.some((hit) => hit.path === '/suite-ping'));
  });

  it('starts environment and proxies via gateway', async () => {
    const list = await json(`${base}/api/environments`, { headers: auth });
    const env = list.body.environments.find((e) => e.name === 'Suite API')
      ?? list.body.environments[0];
    assert.ok(env);

    let r = await json(`${base}/api/environments/${env.id}/start`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.running, true);

    const health = await fetch(`${base}/m/${env.id}/health`);
    assert.ok(health.status < 500);

    r = await json(`${base}/api/environments/${env.id}/stop`, {
      method: 'POST',
      headers: auth
    });
    assert.equal(r.status, 200);
  });

  it('X10/GW-1: POST through /m/:envId reaches the mock with the same body bytes', async () => {
    const list = await json(`${base}/api/environments`, { headers: auth });
    const env = list.body.environments.find((e) => e.name === 'Suite API');
    let r = await json(`${base}/api/environments/${env.id}/routes`, {
      method: 'POST',
      headers: { ...auth, 'If-Match': `"${env.version}"` },
      body: JSON.stringify({
        method: 'POST',
        path: '/echo-body',
        responses: [
          {
            label: 'echo',
            enabled: true,
            statusCode: 200,
            headers: [],
            body: '',
            latencyMs: 0,
            isDefault: true,
            rules: [],
            rulesOperator: 'OR',
            mode: 'script',
            script: {
              source:
                'export default async function handler(event) { return { statusCode: 200, body: { got: event.body } }; }'
            }
          }
        ]
      })
    });
    assert.equal(r.status, 201);
    r = await json(`${base}/api/environments/${env.id}/start`, { method: 'POST', headers: auth });
    assert.equal(r.status, 200);

    const text = 'hello gateway body \u00e9\u4e16';
    let res = await fetch(`${base}/m/${env.id}/echo-body`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: text
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { got: text });

    res = await fetch(`${base}/m/${env.id}/echo-body`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 1999, currency: 'IDR' })
    });
    assert.deepEqual(await res.json(), { got: { amount: 1999, currency: 'IDR' } });

    await json(`${base}/api/environments/${env.id}/stop`, { method: 'POST', headers: auth });
  });

  it('deletes workspace', async () => {
    const list = await json(`${base}/api/environments`, { headers: auth });
    const ws = list.body.workspaces.find((w) => w.name === 'Suite WS');
    if (!ws) return;
    const r = await json(`${base}/api/workspaces/${ws.id}`, {
      method: 'DELETE',
      headers: auth
    });
    assert.equal(r.status, 204);
  });
});
