import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cli = path.join(root, 'packages/cli/dist/cli.js');

function run(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, opts.timeoutMs ?? 8000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('mockora CLI', () => {
  it('prints usage without command', async () => {
    const r = await run([]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /mockora start/);
  });

  it('starts an environment from JSON and serves /health', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mockora-cli-'));
    const file = path.join(dir, 'env.json');
    const port = 4317;
    writeFileSync(
      file,
      JSON.stringify({
        name: 'CLI env',
        port,
        hostname: '127.0.0.1',
        cors: true,
        routes: [
          {
            method: 'GET',
            path: '/health',
            responses: [
              {
                label: 'OK',
                enabled: true,
                statusCode: 200,
                headers: [{ key: 'Content-Type', value: 'application/json' }],
                body: '{"ok":true,"via":"cli"}',
                latencyMs: 0,
                isDefault: true,
                rules: [],
                rulesOperator: 'OR',
                mode: 'static'
              }
            ]
          }
        ]
      })
    );

    const child = spawn(
      process.execPath,
      [cli, 'start', file, '--port', String(port)],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          const body = await res.json();
          assert.equal(body.via, 'cli');
          ready = true;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    child.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
    assert.equal(ready, true);
  });
});
