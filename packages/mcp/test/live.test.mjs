#!/usr/bin/env node
/**
 * Live smoke: the built @mockora/mcp bundle over stdio against a real local
 * Mockora API (apps/api/dist), in desktop mode (token file, M6) and server
 * mode (personal tokens, M3). Needs `npm run build -w @mockora/api`; skips
 * with a message when the API build is missing unless MOCKORA_REQUIRE_LIVE=1.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { json, startApi, testAdminKey } from '../../../apps/api/test/helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(here, '../dist/index.js');
const API_DIST = path.resolve(here, '../../../apps/api/dist/index.js');
const ready = existsSync(BIN) && existsSync(API_DIST);
const skip = !ready && process.env.MOCKORA_REQUIRE_LIVE !== '1' ? 'build @mockora/api and @mockora/mcp first' : false;

async function mcpClient(env) {
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    stderr: 'pipe'
  });
  transport.stderr?.on('data', (d) => stderr.push(String(d)));
  const client = new Client({ name: 'live-test', version: '1.0.0' });
  await client.connect(transport);
  const outputs = [];
  return {
    client,
    stderr,
    outputs,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      const text = r.content.map((c) => c.text).join('\n');
      outputs.push(text);
      let data = text;
      try {
        data = JSON.parse(text);
      } catch {}
      return { isError: Boolean(r.isError), data, text };
    },
    close: () => client.close()
  };
}

const expectOk = (r) => {
  assert.equal(r.isError, false, r.text);
  return r.data;
};

describe('live: desktop mode (M6 token file)', { skip }, () => {
  let api;
  let mcp;
  let envId;
  let version;
  let mockUrl;

  before(async () => {
    api = await startApi({ port: 4471, env: { MOCKORA_MODE: 'desktop', MOCKORA_APP_VERSION: 'live-test' } });
    const file = path.join(api.dataDir, 'mcp-token.json');
    mcp = await mcpClient({ MOCKORA_TOKEN_FILE: file });
  });
  after(async () => {
    await mcp?.close();
    await api?.stop();
  });

  it('get_status reports desktop mode, the API version and the token scopes (§3)', async () => {
    const s = expectOk(await mcp.call('get_status'));
    assert.equal(s.mode, 'desktop');
    assert.match(s.apiVersion, /^1\./);
    assert.deepEqual(s.token.scopes, ['read', 'write', 'traffic']);
    assert.equal(s.tokenSource, 'file');
    assert.ok(mcp.stderr.join('').includes('desktop mode, API 1.'), mcp.stderr.join(''));
  });

  it('create environment, routes (static, script with static fields A7, sse) and start it', async () => {
    const created = expectOk(await mcp.call('create_environment', { name: 'Live', port: 4481 }));
    envId = created.environment.id;
    version = created.environment.version;
    let r = expectOk(await mcp.call('create_route', { environmentId: envId, expectedVersion: version, method: 'GET', path: '/hello', responses: [{ body: { hi: 'there' } }] }));
    version = r.version;
    r = expectOk(
      await mcp.call('create_route', {
        environmentId: envId,
        expectedVersion: version,
        method: 'POST',
        path: '/hook',
        responses: [{ mode: 'script', statusCode: 418, body: 'static', headers: [{ key: 'X-Static', value: '1' }], script: { source: "export default async function handler(){ return { statusCode: 202, body: { ok: true } } }" } }]
      })
    );
    version = r.version;
    // M-T19: saved without the hidden static fields
    const hook = expectOk(await mcp.call('get_route', { environmentId: envId, routeId: r.id }));
    assert.deepEqual([hook.route.responses[0].statusCode, hook.route.responses[0].headers, hook.route.responses[0].body], [200, [], '']);
    // M-T27: an sse response is saved
    r = expectOk(
      await mcp.call('create_route', {
        environmentId: envId,
        expectedVersion: version,
        method: 'GET',
        path: '/events',
        responses: [{ mode: 'sse', sse: { source: 'events', events: [{ event: 'tick', data: 'one' }, { data: 'two' }], afterLast: 'close' } }]
      })
    );
    version = r.version;
    const started = expectOk(await mcp.call('start_mock', { environmentId: envId }));
    assert.equal(started.running, true);
    mockUrl = started.url;
    assert.match(mockUrl, /^http:\/\/127\.0\.0\.1:4481/);
  });

  it('the mock answers; M-T27 the SSE stream works through the /m gateway', async () => {
    const hello = await fetch(`${mockUrl}/hello`);
    assert.equal(hello.status, 200);
    assert.deepEqual(await hello.json(), { hi: 'there' });
    const hook = await fetch(`${mockUrl}/hook`, { method: 'POST' });
    assert.equal(hook.status, 202);
    const sse = await fetch(`${api.base}/m/${envId}/events`);
    assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await sse.text();
    assert.match(text, /event: tick\ndata: one/);
    assert.match(text, /data: two/);
    await fetch(`${mockUrl}/nope?token=leaky`);
  });

  it('get_logs, verify_calls (M-T26), list_unmatched_requests, get_scenario_state', async () => {
    const logs = expectOk(await mcp.call('get_logs', { environmentId: envId, limit: 50 }));
    const rows = logs.untrustedContent.data;
    assert.ok(rows.some((r) => r.path === '/hello' && r.matched === 'route'));
    assert.ok(rows.some((r) => r.path.startsWith('/nope?token=[redacted]')));
    const v = expectOk(await mcp.call('verify_calls', { environmentId: envId, method: 'GET', path: '/hello', count: 2 }));
    assert.equal(v.ok, false);
    assert.equal(v.actualCount, 1);
    const un = expectOk(await mcp.call('list_unmatched_requests', { environmentId: envId }));
    assert.ok(JSON.stringify(un.untrustedContent.data).includes('/nope'));
    const sc = expectOk(await mcp.call('get_scenario_state', { environmentId: envId }));
    assert.equal(sc.running, true);
  });

  it('M-T25: MCP and Studio edit at once: one 412, no lost update', async () => {
    const env = expectOk(await mcp.call('get_environment', { environmentId: envId }));
    const studio = await json(`${api.base}/api/environments/${envId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'if-match': `"${env.version}"` },
      body: JSON.stringify({ latencyMs: 5 })
    });
    assert.equal(studio.status, 200);
    const r = await mcp.call('update_environment', { environmentId: envId, expectedVersion: env.version, name: 'Lost?' });
    assert.equal(r.data.error.code, 'version_conflict');
    assert.equal(r.data.error.details.currentVersion, env.version + 1);
    const now = expectOk(await mcp.call('get_environment', { environmentId: envId }));
    assert.equal(now.environment.latencyMs, 5);
    assert.equal(now.name, 'Live');
  });

  it('M-T10: API stopped → api_unreachable with "Start Mockora desktop"', async () => {
    await mcp.call('stop_mock', { environmentId: envId });
    await api.stop({ keepData: true });
    const r = await mcp.call('list_environments');
    assert.equal(r.data.error.code, 'api_unreachable');
    assert.match(r.data.error.message, /Start Mockora desktop/);
  });
});

describe('live: server mode (M3 personal tokens)', { skip }, () => {
  const ADMIN = testAdminKey();
  const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  let api;
  let ws;
  let envId;
  const clients = [];

  async function tokenClient(scopes) {
    const res = await json(`${api.base}/api/auth/tokens`, { method: 'POST', headers: admin, body: JSON.stringify({ name: `live-${scopes.join('-')}`, scopes, workspaceId: ws }) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const c = await mcpClient({ MOCKORA_API_URL: api.base, MOCKORA_TOKEN: res.body.secret });
    clients.push(c);
    return { mcp: c, token: res.body.token };
  }

  before(async () => {
    api = await startApi({ port: 4473, env: { MOCKORA_ADMIN_API_KEY: ADMIN } });
    const list = await json(`${api.base}/api/environments`, { headers: admin });
    ws = list.body.workspaces[0].id;
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await api?.stop();
  });

  it('full-scope token: build a sequential route, M-T28 reset_scenarios keeps the journal', async () => {
    const { mcp } = await tokenClient(['read', 'write', 'traffic', 'destructive']);
    const created = expectOk(await mcp.call('create_environment', { name: 'Server live', port: 4482 }));
    envId = created.environment.id;
    assert.equal(created.environment.workspaceId, ws, 'token workspace used by default');
    const r = expectOk(
      await mcp.call('create_route', {
        environmentId: envId,
        expectedVersion: created.environment.version,
        method: 'GET',
        path: '/seq',
        responseMode: 'sequential',
        sequenceEnd: 'stick-on-last',
        responses: [{ body: 'one', headers: [{ key: 'Content-Type', value: 'text/plain' }] }, { body: 'two', isDefault: false, headers: [{ key: 'Content-Type', value: 'text/plain' }] }]
      })
    );
    assert.equal(r.responseMode, 'sequential');
    expectOk(await mcp.call('start_mock', { environmentId: envId }));
    const hit = async () => (await fetch(`${api.base}/m/${envId}/seq`)).text();
    assert.equal(await hit(), 'one');
    assert.equal(await hit(), 'two');
    expectOk(await mcp.call('reset_scenarios', { environmentId: envId, confirm: true }));
    assert.equal(await hit(), 'one', 'sequence back to the start');
    const v = expectOk(await mcp.call('verify_calls', { environmentId: envId, path: '/seq', count: { exactly: 3 } }));
    assert.equal(v.ok, true, 'journal kept');
  });

});

describe('live: M-T21 API major mismatch fails on start', { skip }, () => {
  it('exits with api_version_unsupported', async () => {
    const http = await import('node:http');
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, apiVersion: '2.0.0', runtime: 'server' }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [BIN], {
      env: { PATH: process.env.PATH ?? '', MOCKORA_API_URL: `http://127.0.0.1:${server.address().port}`, MOCKORA_TOKEN: `mkt_${randomBytes(12).toString('hex')}` },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const code = await new Promise((r) => child.on('exit', r));
    server.close();
    assert.equal(code, 2);
    assert.match(err, /api_version_unsupported/);
    assert.match(err, /needs API 1\.x/);
  });
});
