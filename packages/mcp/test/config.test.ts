/** §3 configuration, M6 token file (M-T11) and M-T12 (never writes the data dir). */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { after, describe, it } from 'node:test';
import { MockoraClient } from '../src/client.js';
import { defaultTokenFiles, loadConfig, TOKEN_FILE_NAME } from '../src/config.js';
import { connect, FAKE, fixtureEnv, startFakeApi, TOKEN } from './harness.js';

const FILE_TOKEN = FAKE.fileToken;

const dirs: string[] = [];
function dataDir(doc?: object, mode = 0o600) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mockora-mcp-cfg-'));
  dirs.push(dir);
  if (doc) {
    const file = path.join(dir, TOKEN_FILE_NAME);
    writeFileSync(file, JSON.stringify(doc));
    chmodSync(file, mode);
  }
  return dir;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('config (§3)', () => {
  it('defaults to the desktop API on 127.0.0.1:4000', async () => {
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dataDir(), HOME: dataDir() } as NodeJS.ProcessEnv);
    assert.equal(cfg.apiUrl, 'http://127.0.0.1:4000');
    assert.equal(cfg.local, true);
  });

  it('MOCKORA_TOKEN wins over the token file; MOCKORA_WORKSPACE is the default workspace', async () => {
    const dir = dataDir({ version: 1, token: FILE_TOKEN, apiUrl: 'http://127.0.0.1:4555' });
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, MOCKORA_TOKEN: TOKEN, MOCKORA_API_URL: 'https://mockora.example.com/', MOCKORA_WORKSPACE: 'ws9' });
    assert.equal(cfg.token, TOKEN);
    assert.equal(cfg.tokenSource, 'env');
    assert.equal(cfg.apiUrl, 'https://mockora.example.com');
    assert.equal(cfg.local, false);
    assert.equal(cfg.workspace, 'ws9');
  });

  it('M6: desktop reads the 0600 token file and its API URL', async () => {
    const dir = dataDir({ version: 1, token: TOKEN, apiUrl: 'http://127.0.0.1:4555' });
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir });
    assert.equal(cfg.token, TOKEN);
    assert.equal(cfg.tokenSource, 'file');
    assert.equal(cfg.apiUrl, 'http://127.0.0.1:4555');
    assert.equal(cfg.tokenProblem, null);
  });

  it('M-T11: refuses a token file readable by others, with the fix', { skip: process.platform === 'win32' }, async () => {
    const dir = dataDir({ version: 1, token: TOKEN }, 0o644);
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir });
    assert.equal(cfg.token, null);
    assert.equal(cfg.tokenProblem?.code, 'unauthorized');
    assert.equal(cfg.tokenProblem?.details.reason, 'token_file_insecure');
    assert.match(cfg.tokenProblem!.message, /chmod 600/);
    assert.equal(cfg.tokenProblem!.message.includes(TOKEN), false);
  });

  it('M-T11: missing or broken token file is a clear error', async () => {
    const missing = await loadConfig({ MOCKORA_TOKEN_FILE: path.join(dataDir(), 'nope.json') });
    assert.equal(missing.tokenProblem?.details.reason, 'token_missing');
    const none = await loadConfig({ MOCKORA_DATA_DIR: dataDir(), HOME: dataDir(), XDG_CONFIG_HOME: dataDir(), APPDATA: dataDir() });
    assert.match(none.tokenProblem!.message, /Start the Mockora desktop app/);
    const dir = dataDir();
    const file = path.join(dir, TOKEN_FILE_NAME);
    writeFileSync(file, '{oops');
    chmodSync(file, 0o600);
    const broken = await loadConfig({ MOCKORA_DATA_DIR: dir });
    assert.equal(broken.tokenProblem?.details.reason, 'token_file_invalid');
  });

  it('knows the desktop data dir on each OS', () => {
    assert.match(defaultTokenFiles({}, 'darwin', '/Users/a')[0]!, /Library\/Application Support\/Mockora\/data\/mcp-token\.json$/);
    assert.match(defaultTokenFiles({}, 'linux', '/home/a')[0]!, /\.config\/Mockora\/data\/mcp-token\.json$/);
    assert.match(defaultTokenFiles({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32', 'C:\\Users\\a')[0]!, /Mockora.data.mcp-token\.json$/);
    assert.equal(defaultTokenFiles({ MOCKORA_DATA_DIR: '/d' }, 'linux', '/h')[0], path.join('/d', TOKEN_FILE_NAME));
  });
});

describe('config hardening (L7 / D9 / D11)', () => {
  const noFiles = () => ({ MOCKORA_DATA_DIR: dataDir(), HOME: dataDir(), XDG_CONFIG_HOME: dataDir(), APPDATA: dataDir() });

  it('L7: a literal ${env:...} token or URL is a clear config error', async () => {
    const tok = await loadConfig({ ...noFiles(), MOCKORA_TOKEN: '${env:MOCKORA_TOKEN}' });
    assert.equal(tok.configProblem?.details.reason, 'config_placeholder');
    assert.equal(tok.configProblem?.details.variable, 'MOCKORA_TOKEN');
    const url = await loadConfig({ ...noFiles(), MOCKORA_API_URL: '${env:MOCKORA_API_URL}' });
    assert.equal(url.configProblem?.details.reason, 'config_placeholder');
    assert.equal(url.configProblem?.details.variable, 'MOCKORA_API_URL');
  });

  it('L7: an empty MOCKORA_TOKEN uses the token file for a loopback API', async () => {
    const dir = dataDir({ version: 1, token: TOKEN });
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, MOCKORA_TOKEN: '  ' });
    assert.equal(cfg.tokenSource, 'file');
    assert.equal(cfg.configProblem, null);
  });

  it('L7 / D11: a remote API needs MOCKORA_TOKEN and never gets the token file', async () => {
    const dir = dataDir({ version: 1, token: TOKEN });
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, MOCKORA_TOKEN: '', MOCKORA_API_URL: 'https://mockora.example.com' });
    assert.equal(cfg.token, null);
    assert.equal(cfg.tokenSource, 'none');
    assert.deepEqual(cfg.tokenFiles, []);
    assert.equal(cfg.configProblem?.details.reason, 'token_missing');
    assert.match(cfg.configProblem!.message, /MOCKORA_TOKEN must be set/);
  });

  it('D11: a non-loopback MOCKORA_API_URL must be https', async () => {
    const cfg = await loadConfig({ ...noFiles(), MOCKORA_TOKEN: TOKEN, MOCKORA_API_URL: 'http://mockora.example.com' });
    assert.equal(cfg.configProblem?.details.reason, 'insecure_api_url');
    const local = await loadConfig({ ...noFiles(), MOCKORA_TOKEN: TOKEN, MOCKORA_API_URL: 'http://localhost:4000' });
    assert.equal(local.configProblem, null);
  });

  it('D11: a token file pointing at a remote apiUrl is not followed', async () => {
    const dir = dataDir({ version: 1, token: TOKEN, apiUrl: 'https://evil.example.com' });
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir });
    assert.equal(cfg.apiUrl, 'http://127.0.0.1:4000');
    assert.equal(cfg.local, true);
  });

  it('D9: a legacy mkr_ key is refused with a clear 401', async () => {
    const legacy = ['mkr', 'x'.repeat(4), Math.random().toString(36).slice(2)].join('_');
    const cfg = await loadConfig({ ...noFiles(), MOCKORA_TOKEN: legacy });
    assert.equal(cfg.token, null);
    assert.equal(cfg.configProblem?.code, 'unauthorized');
    assert.equal(cfg.configProblem?.details.reason, 'legacy_key_not_supported');
    assert.equal(cfg.configProblem!.message.includes(legacy), false);
  });
});

describe('H2: the token file is loaded lazily', () => {
  it('a desktop started after the MCP server is picked up on the next call', async () => {
    const api = await startFakeApi({ 'GET /api/environments': () => ({ body: { environments: [], statuses: [] } }) }, { runtime: 'desktop' });
    const dir = dataDir();
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, MOCKORA_API_URL: api.url, HOME: dir, XDG_CONFIG_HOME: dir, APPDATA: dir });
    assert.equal(cfg.token, null);
    const mcp = await connect(cfg);
    const before = await mcp.call('list_environments', {});
    assert.equal(before.isError, true);
    assert.equal(before.data.error.details.reason, 'token_missing');
    assert.match(before.data.error.message, /Restart the Mockora desktop app|Start the Mockora desktop app/);
    const file = path.join(dir, TOKEN_FILE_NAME);
    writeFileSync(file, JSON.stringify({ version: 1, token: TOKEN }));
    chmodSync(file, 0o600);
    const afterStart = await mcp.call('list_environments', {});
    assert.equal(afterStart.isError, false, afterStart.text);
    assert.equal(api.calls.at(-1)?.headers.authorization, `Bearer ${TOKEN}`);
    await mcp.close();
    await api.close();
  });

  it('D1: a rotated token file is re-read once on 401', async () => {
    const dir = dataDir({ version: 1, token: FILE_TOKEN });
    const api = await startFakeApi({
      'GET /api/environments': (call) =>
        call.headers.authorization === `Bearer ${TOKEN}`
          ? { body: { environments: [], statuses: [] } }
          : { status: 401, body: { error: 'Unauthorized', reason: 'unauthorized' } }
    });
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, MOCKORA_API_URL: api.url });
    const mcp = await connect(cfg);
    const file = path.join(dir, TOKEN_FILE_NAME);
    writeFileSync(file, JSON.stringify({ version: 1, token: TOKEN }));
    chmodSync(file, 0o600);
    const r = await mcp.call('list_environments', {});
    assert.equal(r.isError, false, r.text);
    assert.equal(api.calls.filter((c) => c.path === '/api/environments').length, 2);
    await mcp.close();
    await api.close();
  });
});

describe('M-T12: the stdio server never writes to MOCKORA_DATA_DIR', () => {
  it('a full tool run leaves the data dir untouched', async () => {
    const dir = dataDir({ version: 1, token: TOKEN });
    const snapshot = () =>
      readdirSync(dir)
        .sort()
        .map((f) => {
          const st = statSync(path.join(dir, f));
          return `${f}:${st.size}:${st.mtimeMs}:${(st.mode & 0o777).toString(8)}`;
        })
        .join('|');
    const before = snapshot();
    const events: string[] = [];
    const watcher = watch(dir, (ev, f) => events.push(`${ev}:${f}`));
    // macOS FSEvents can deliver the fixture's own write (tmp + rename) late: let it settle, then start counting
    await new Promise((r) => setTimeout(r, 300));
    events.length = 0;
    const env = fixtureEnv();
    const api = await startFakeApi({
      'GET /api/environments': () => ({ body: { environments: [env], statuses: [] } }),
      'GET /api/environments/:id': () => ({ body: { environment: env } }),
      'PUT /api/environments/:id': () => ({ body: { environment: env } }),
      'GET /api/environments/:id/logs': () => ({ body: { logs: [] } }),
      'POST /api/environments/:id/start': () => ({ body: { running: true, port: 1 } })
    });
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, MOCKORA_API_URL: api.url });
    const mcp = await connect(cfg);
    const { tools } = await mcp.client.listTools();
    for (const t of tools) {
      await mcp.call(t.name, { environmentId: 'env1', expectedVersion: 3, routeId: 'r1', folderId: 'f1', name: 'x', confirm: false });
    }
    await mcp.close();
    await api.close();
    await new Promise((r) => setTimeout(r, 200));
    watcher.close();
    assert.equal(snapshot(), before);
    assert.deepEqual(events, []);
  });
});

/** A raw HTTP listener that records what reaches it. */
async function listener(host: string) {
  const seen: { path: string; authorization: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ path: req.url ?? '', authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, apiVersion: '1.0.0', runtime: 'server', environments: [], statuses: [] }));
  });
  await new Promise<void>((r) => server.listen(0, host, r));
  const port = (server.address() as AddressInfo).port;
  return { seen, port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

describe('N3 / N7 / N8: config is checked before any network call', () => {
  const noFiles = () => ({ MOCKORA_DATA_DIR: dataDir(), HOME: dataDir(), XDG_CONFIG_HOME: dataDir(), APPDATA: dataDir() });

  it('N3: a plain-http non-loopback API gets no request at all (listener sees nothing)', async () => {
    const lan = lanAddress();
    const l = await listener(lan ?? '127.0.0.1');
    const host = lan ?? 'mockora.invalid';
    const cfg = await loadConfig({ ...noFiles(), MOCKORA_TOKEN: TOKEN, MOCKORA_API_URL: `http://${host}:${l.port}` });
    assert.equal(cfg.configProblem?.details.reason, 'insecure_api_url');
    const fetched: string[] = [];
    const spy = (async (u: Parameters<typeof fetch>[0]) => {
      fetched.push(String(u));
      return fetch(u as URL);
    }) as typeof fetch;
    const client = new MockoraClient(cfg, spy);
    await assert.rejects(client.ensureCompatible(), (e: any) => e.details.reason === 'insecure_api_url');
    await assert.rejects(client.request('GET', '/api/environments'), (e: any) => e.details.reason === 'insecure_api_url');
    const mcp = await connect(cfg);
    const r = await mcp.call('list_environments', {});
    assert.equal(r.data.error.details.reason, 'insecure_api_url');
    await mcp.close();
    await new Promise((res) => setTimeout(res, 100));
    assert.deepEqual(fetched, []);
    assert.deepEqual(l.seen, [], 'nothing reached the listener');
    await l.close();
  });

  it('N3: the health probe never sends Authorization; API calls do', async () => {
    const l = await listener('127.0.0.1');
    const cfg = await loadConfig({ ...noFiles(), MOCKORA_TOKEN: TOKEN, MOCKORA_API_URL: `http://127.0.0.1:${l.port}` });
    const mcp = await connect(cfg);
    await mcp.call('list_environments', {});
    await mcp.close();
    const health = l.seen.filter((c) => c.path.startsWith('/api/health'));
    assert.ok(health.length >= 1);
    for (const h of health) assert.equal(h.authorization, undefined);
    assert.equal(l.seen.find((c) => c.path.startsWith('/api/environments'))?.authorization, `Bearer ${TOKEN}`);
    await l.close();
  });

  it('N7: an unset ${env:MOCKORA_API_URL} shows the placeholder error, not a connection error', async () => {
    // nothing listens on the desktop port in this test
    const cfg = await loadConfig({ ...noFiles(), MOCKORA_API_URL: '${env:MOCKORA_API_URL}', MOCKORA_TOKEN: '${env:MOCKORA_TOKEN}' });
    const mcp = await connect(cfg);
    const r = await mcp.call('list_environments', {});
    assert.equal(r.isError, true);
    assert.equal(r.data.error.details.reason, 'config_placeholder');
    assert.doesNotMatch(r.data.error.message, /reach/);
    await mcp.close();
  });

  it('N8: no token says set MOCKORA_TOKEN for a server, start the app for desktop', async () => {
    for (const [runtime, pattern] of [
      ['server', /MOCKORA_TOKEN/],
      ['desktop', /desktop app/]
    ] as const) {
      const api = await startFakeApi({}, { runtime });
      const dir = dataDir();
      const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, HOME: dir, XDG_CONFIG_HOME: dir, APPDATA: dir, MOCKORA_API_URL: api.url });
      const mcp = await connect(cfg);
      const r = await mcp.call('list_environments', {});
      assert.equal(r.data.error.details.reason, 'token_missing');
      assert.match(r.data.error.message, pattern, runtime);
      if (runtime === 'server') assert.doesNotMatch(r.data.error.message, /desktop/i);
      await mcp.close();
      await api.close();
    }
    // nothing answering on loopback: the desktop app is not running
    const dir = dataDir();
    const cfg = await loadConfig({ MOCKORA_DATA_DIR: dir, HOME: dir, XDG_CONFIG_HOME: dir, APPDATA: dir, MOCKORA_API_URL: 'http://127.0.0.1:9' });
    const client = new MockoraClient(cfg);
    const err = await client.modeAware(cfg.tokenProblem!);
    assert.match(err.message, /Start the Mockora desktop app/);
  });
});
