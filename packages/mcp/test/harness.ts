import { randomBytes } from 'node:crypto';
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MockoraClient } from '../src/client.js';
import type { Config } from '../src/config.js';
import { createServer } from '../src/server.js';

export type Call = { method: string; path: string; query: URLSearchParams; headers: IncomingHttpHeaders; body: unknown };
export type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
export type Handler = (call: Call, params: Record<string, string>) => Reply | Promise<Reply>;

/** A fresh fake token per run (never a committed literal). */
export const TOKEN = `mkt_test_${randomBytes(16).toString('hex')}`;

/** Look-alike secrets for the redaction tests, generated per run so no literal sits in the repo. */
const rnd = () => randomBytes(9).toString('hex');
export const FAKE = {
  cookie: `sid=${rnd()}`,
  bearer: rnd(),
  envHeader: rnd(),
  urlUser: `u${rnd()}`,
  urlPass: `p${rnd()}`,
  urlKey: rnd(),
  password: rnd(),
  upstreamBearer: rnd(),
  sessionCookie: `session=${rnd()}`,
  logQuery: rnd(),
  logCookie: `sid=${rnd()}`,
  respCookie: `a=${rnd()}`,
  queryToken: rnd(),
  plainCookie: `c=${rnd()}`,
  envToken: `mke_${rnd()}`,
  targetUser: `u${rnd()}`,
  targetPass: `p${rnd()}`,
  targetToken: rnd(),
  fileToken: rnd()
};

/**
 * Fake Mockora API: routes are `METHOD /api/path/:param`. /api/health and
 * /api/auth/status answer by default and are not recorded in `calls`.
 */
export async function startFakeApi(routes: Record<string, Handler> = {}, opts: { apiVersion?: string | null; scopes?: string[]; runtime?: 'desktop' | 'server' } = {}) {
  const calls: Call[] = [];
  const table = new Map<string, Handler>(Object.entries(routes));
  const defaults: Record<string, Handler> = {
    'GET /api/health': () => ({
      body: { ok: true, status: 'ok', service: 'mockora-api', runtime: opts.runtime ?? 'server', ...(opts.apiVersion === null ? {} : { apiVersion: opts.apiVersion ?? '1.0.0' }) }
    }),
    'GET /api/auth/status': () => ({
      body: {
        authRequired: true,
        role: 'editor',
        effectiveRole: 'editor',
        token: { id: 't1', name: 'mcp', kind: 'personal', scopes: opts.scopes ?? ['read', 'write', 'traffic', 'destructive'], workspaceId: 'ws1', expiresAt: null }
      }
    })
  };
  const match = (method: string, path: string): [Handler, Record<string, string>] | null => {
    for (const [key, h] of [...table.entries(), ...Object.entries(defaults)]) {
      const [m, pattern] = key.split(' ') as [string, string];
      if (m !== method) continue;
      const a = pattern.split('/');
      const b = path.split('/');
      if (a.length !== b.length) continue;
      const params: Record<string, string> = {};
      if (a.every((seg, i) => (seg.startsWith(':') ? ((params[seg.slice(1)] = decodeURIComponent(b[i]!)), true) : seg === b[i]))) {
        return [h, params];
      }
    }
    return null;
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      const call: Call = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, headers: req.headers, body };
      const found = match(call.method, call.path);
      if (!['/api/health', '/api/auth/status'].includes(call.path)) calls.push(call);
      const reply: Reply = found ? await found[0](call, found[1]) : { status: 404, body: { error: `no fake route ${call.method} ${call.path}` } };
      const status = reply.status ?? 200;
      res.writeHead(status, { 'content-type': typeof reply.body === 'string' ? 'text/plain' : 'application/json', ...(reply.headers ?? {}) });
      res.end(status === 204 || reply.body === undefined ? undefined : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    calls,
    set(key: string, h: Handler) {
      table.set(key, h);
    },
    reset() {
      calls.length = 0;
    },
    close: () => new Promise<void>((r) => server.close(() => r()))
  };
}

export function testConfig(apiUrl: string, over: Partial<Config> = {}): Config {
  return {
    apiUrl,
    token: TOKEN,
    tokenSource: 'env',
    tokenFile: null,
    tokenProblem: null,
    configProblem: null,
    tokenFiles: [],
    workspace: null,
    local: true,
    ...over
  };
}

export type ToolOut = { isError: boolean; data: any; text: string };

/** An MCP client connected in-memory to a fresh server for `config`. */
export async function connect(config: Config) {
  const server = createServer(new MockoraClient(config));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  const outputs: string[] = [];
  return {
    client,
    outputs,
    async call(name: string, args: Record<string, unknown> = {}): Promise<ToolOut> {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      const text = r.content.map((c) => c.text).join('\n');
      outputs.push(text);
      let data: any = text;
      try {
        data = JSON.parse(text);
      } catch {
        /* SDK validation errors are plain text */
      }
      return { isError: Boolean(r.isError), data, text };
    },
    close: async () => {
      await client.close();
      await server.close();
    }
  };
}

/** A small environment with secrets in the places redaction must cover. */
export function fixtureEnv(over: Record<string, unknown> = {}) {
  return {
    id: 'env1',
    workspaceId: 'ws1',
    name: 'Orders',
    sortOrder: 0,
    port: 3101,
    hostname: '127.0.0.1',
    endpointPrefix: 'api',
    cors: true,
    latencyMs: 0,
    headers: [{ key: 'X-Api-Key', value: FAKE.envHeader }],
    proxy: { enabled: false, upstreamBaseUrl: '', removePrefix: false },
    tls: { enabled: false },
    trafficMode: 'mock',
    cassetteTargetBaseUrl: `https://${FAKE.urlUser}:${FAKE.urlPass}@upstream.example.com/v1?api_key=${FAKE.urlKey}`,
    cassetteMatchMode: 'occurrence',
    protocols: {},
    folders: [
      { id: 'f1', name: 'Users', sortOrder: 0 },
      { id: 'f2', name: 'Orders', sortOrder: 1 }
    ],
    routes: [
      {
        id: 'r1',
        type: 'http',
        method: 'GET',
        path: '/users',
        enabled: true,
        documentation: 'List users',
        folderId: 'f1',
        responses: [
          {
            id: 'resp1',
            label: 'OK',
            enabled: true,
            statusCode: 200,
            headers: [
              { key: 'Content-Type', value: 'application/json' },
              { key: 'Set-Cookie', value: FAKE.cookie },
              { key: 'Authorization', value: `Bearer ${FAKE.bearer}` }
            ],
            body: '[]',
            latencyMs: 0,
            isDefault: true,
            rules: [],
            rulesOperator: 'OR',
            mode: 'static'
          }
        ]
      },
      {
        id: 'r2',
        type: 'http',
        method: 'POST',
        path: '/orders',
        enabled: true,
        documentation: '',
        folderId: null,
        responses: [
          { id: 'resp2', label: 'Created', enabled: true, statusCode: 201, headers: [], body: '{}', latencyMs: 0, isDefault: true, rules: [], rulesOperator: 'OR', mode: 'static' }
        ]
      }
    ],
    data: [],
    callbacks: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    version: 3,
    ...over
  };
}
