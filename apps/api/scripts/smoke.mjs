#!/usr/bin/env node
/**
 * HTTP smoke for Mockora API (desktop/file mode).
 * Usage: node apps/api/scripts/smoke.mjs [baseUrl]
 */
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const baseArg = process.argv[2];
const PORT = 4199;
const KEY = `mkr_smoke_${randomBytes(16).toString('hex')}`;
const dataDir = mkdtempSync(path.join(tmpdir(), 'mockora-smoke-'));

async function wait(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function runAgainst(base) {
  const auth = { Authorization: `Bearer ${KEY}` };
  let r = await fetchJson(`${base}/api/health`);
  if (r.status !== 200 || !r.body.ok) throw new Error('health failed');

  r = await fetchJson(`${base}/api/environments`);
  if (r.status !== 401) throw new Error('expected 401 without auth');

  r = await fetchJson(`${base}/api/environments`, { headers: auth });
  if (r.status !== 200) throw new Error('list failed');
  const wsId = r.body.workspaces?.[0]?.id;
  if (!wsId) throw new Error('expected bootstrap workspace');

  // Fresh installs no longer seed a demo env — create one for smoke.
  let envId = r.body.environments?.[0]?.id;
  if (!envId) {
    r = await fetchJson(`${base}/api/environments`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Smoke env', workspaceId: wsId })
    });
    if (r.status !== 201 || !r.body?.id) throw new Error('create env failed');
    envId = r.body.id;
    const version = r.body.version;

    r = await fetchJson(`${base}/api/environments/${envId}/routes`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'If-Match': `"${version}"` },
      body: JSON.stringify({
        method: 'GET',
        path: '/health',
        documentation: 'smoke health',
        responses: [
          {
            label: 'ok',
            enabled: true,
            statusCode: 200,
            headers: [{ key: 'Content-Type', value: 'application/json' }],
            body: '{"ok":true}',
            latencyMs: 0,
            isDefault: true,
            rules: [],
            rulesOperator: 'OR',
            mode: 'static'
          }
        ]
      })
    });
    if (r.status !== 201) throw new Error('create route failed');
  }

  r = await fetchJson(`${base}/api/routes/search?q=health`, { headers: auth });
  if (r.status !== 200 || !Array.isArray(r.body.routes)) {
    throw new Error('route search failed');
  }

  r = await fetchJson(`${base}/api/environments/${envId}/start`, {
    method: 'POST',
    headers: auth
  });
  if (r.status !== 200 || !r.body.running) throw new Error('start failed');

  r = await fetchJson(`${base}/api/gateway/routes`, { headers: auth });
  if (r.status !== 200) throw new Error('gateway routes failed');

  const gw = await fetch(`${base}/m/${envId}/health`);
  if (gw.status >= 500) throw new Error(`gateway proxy failed: ${gw.status}`);

  console.log('smoke ok', { envId, routes: r.body.routes?.length ?? 'n/a' });
}

async function main() {
  if (baseArg) {
    await runAgainst(baseArg.replace(/\/$/, ''));
    return;
  }

  const child = spawn(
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
  let ready = false;
  child.stdout.on('data', (d) => {
    if (String(d).includes('api.listen') || String(d).includes('listening')) {
      ready = true;
    }
  });
  child.stderr.on('data', (d) => process.stderr.write(d));

  for (let i = 0; i < 40 && !ready; i++) {
    try {
      const h = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (h.ok) ready = true;
    } catch {
      await wait(250);
    }
  }
  if (!ready) {
    child.kill('SIGTERM');
    throw new Error('API did not become ready');
  }

  try {
    await runAgainst(`http://127.0.0.1:${PORT}`);
  } finally {
    // Wait for the API to exit: on SIGTERM it flushes the runtime backup
    // (RB-3) into dataDir, so removing the directory first races that write.
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
    });
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(timer);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
