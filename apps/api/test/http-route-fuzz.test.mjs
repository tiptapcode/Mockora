#!/usr/bin/env node
/**
 * MCP QA N1 / N2: paths are case-insensitive, and every spelling of an /api
 * route behaves exactly like its canonical path.
 *
 * Enumerates every registered /api route (the manifest the API writes at
 * startup) and sends it, as raw HTTP so nothing normalises the path first,
 * in casing, letter-escape, duplicate-slash, trailing-slash, `.` and ;param
 * variants, with no credentials and as read, write and non-admin callers.
 * Each variant must get the same status as the canonical path for that
 * caller (so never more access). Encoded `/`, `\`, NUL and `..` get 400.
 * The canonical path must be denied whenever the declared policy denies the
 * caller. Also pins the policy table (M-T1, M-T29, M-T31, §4.5, D9).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { json, root, startApi, testAdminKey } from './helpers.mjs';

const ADMIN = testAdminKey();
const admin = { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const RANK = { viewer: 1, editor: 2, admin: 3 };
const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });

/** Raw request: the path goes on the wire exactly as given. Resolves the status. */
function raw(base, method, rawPath, headers = {}) {
  const u = new URL(base);
  const body = method === 'POST' || method === 'PUT' || method === 'PATCH' ? '{}' : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        method,
        path: rawPath,
        agent,
        headers: {
          ...headers,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(method === 'GET' ? {} : { 'if-match': '*' })
        }
      },
      (res) => {
        // SSE streams never end on their own; anything else is drained so
        // the keep-alive socket is reused (thousands of requests)
        if (String(res.headers['content-type'] ?? '').includes('event-stream')) res.destroy();
        else res.resume();
        resolve(res.statusCode);
      }
    );
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}

/** Raw request with a given JSON body. */
function rawBody(base, method, rawPath, headers, body) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: u.hostname, port: u.port, method, path: rawPath, agent, headers: { ...headers, 'content-type': 'application/json', 'if-match': '*' } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** Routes from the source when the API predates the manifest (to show the old failure). */
function routesFromSource() {
  const out = [];
  for (const f of ['apps/api/src/index.ts', 'apps/api/src/gateway/mock-gateway.ts']) {
    const src = readFileSync(path.join(root, f), 'utf8');
    for (const m of src.matchAll(/app\.(get|post|put|patch|delete)\(\s*'(\/api[^']*)'/g)) {
      out.push({ method: m[1].toUpperCase(), path: m[2], policy: null });
    }
  }
  return out;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const enc = (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;

/** Spellings that must behave exactly like the canonical path. */
function equivalents(p, template) {
  const segs = p.split('/').slice(1);
  const statics = template
    .split('/')
    .slice(1)
    .map((x, i) => (x.startsWith(':') ? -1 : i))
    .filter((i) => i >= 0);
  const join = (a) => `/${a.join('/')}`;
  const out = new Set([
    join(segs.map((x, i) => (statics.includes(i) ? x.toUpperCase() : x))),
    join(segs.map((x, i) => (statics.includes(i) ? cap(x) : x))),
    `/API${p.slice(4)}`,
    `/Api${p.slice(4)}`,
    `${p}/`,
    `${p}//`,
    `${p}/.`,
    `${p};x=1`,
    `/api//${p.slice(5)}`,
    `//${p.slice(1)}`,
    `/./${p.slice(1)}`,
    `/api/./${p.slice(5)}`,
    `/api;v=1/${p.slice(5)}`,
    `/%61pi${p.slice(4)}`,
    `/%41PI${p.slice(4)}`
  ]);
  for (const i of statics) {
    const x = segs[i];
    const up = [...segs];
    up[i] = x.toUpperCase();
    out.add(join(up));
    const e = [...segs];
    e[i] = enc(x[0]) + x.slice(1);
    out.add(join(e));
    const semi = [...segs];
    semi[i] = `${x};p`;
    out.add(join(semi));
    if (i > 0) out.add(`/${segs.slice(0, i).join('/')}//${segs.slice(i).join('/')}`);
  }
  out.delete(p);
  return [...out];
}

/** Spellings that must be rejected (400) or not found, never served. */
function rejected(p) {
  const segs = p.split('/').slice(1);
  const out = [
    `/api%2F${p.slice(5)}`,
    `/api%2f${p.slice(5)}`,
    `/api%5C${p.slice(5)}`,
    `/api/x/../${p.slice(5)}`,
    `/api/%2E%2E/${p.slice(5)}`,
    `${p}%00`,
    `/api%252F${p.slice(5)}`
  ];
  for (let i = 2; i < segs.length; i++) out.push(`/${segs.slice(0, i).join('/')}%2F${segs.slice(i).join('/')}`);
  return out;
}

describe('N1 / N2: route policy fuzz (server mode)', () => {
  let api;
  let manifest;
  let manifestFile;
  const ids = {};
  const callers = {};

  before(async () => {
    manifestFile = path.join(mkdtempSync(path.join(tmpdir(), 'mockora-manifest-')), 'routes.json');
    api = await startApi({
      port: 4297,
      env: {
        MOCKORA_ADMIN_API_KEY: ADMIN,
        MOCKORA_ROUTE_MANIFEST: manifestFile,
        MOCKORA_ROUTE_POLICY_STRICT: '1',
        MOCKORA_TOKEN_WRITE_LIMIT: '100000',
        RATE_LIMIT_MAX: '1000000'
      }
    });
    manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf8')) : null;

    const list = await json(`${api.base}/api/environments`, { headers: admin });
    ids.ws = list.body.workspaces[0].id;
    ids.org = list.body.workspaces[0].organizationId;
    const env = await json(`${api.base}/api/environments`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'Fuzz', port: 4397, workspaceId: ids.ws })
    });
    ids.env = env.body.id;
    const route = await json(`${api.base}/api/environments/${ids.env}/routes`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ method: 'GET', path: '/fuzz', response: { status: 200, body: 'ok' } })
    });
    ids.route = route.body?.route?.id ?? route.body?.id ?? 'r-missing';
    const victim = await json(`${api.base}/api/auth/keys`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'victim', role: 'viewer' })
    });
    ids.key = victim.body.key.id;
    const editorKey = await json(`${api.base}/api/auth/keys`, {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ name: 'editor', role: 'editor' })
    });
    const mint = async (headers, scopes) => {
      const r = await json(`${api.base}/api/auth/tokens`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'fuzz', scopes, workspaceId: ids.ws })
      });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body;
    };
    const victimToken = await mint(admin, ['read']);
    ids.token = victimToken.token.id;
    const bearer = (s) => ({ Authorization: `Bearer ${s}` });
    callers.none = { kind: 'none', headers: {} };
    callers.read = { kind: 'token', scopes: ['read'], headers: bearer((await mint(admin, ['read'])).secret) };
    callers.write = { kind: 'token', scopes: ['read', 'write'], headers: bearer((await mint(admin, ['read', 'write'])).secret) };
    const editorHeaders = { ...bearer(editorKey.body.secret), 'content-type': 'application/json' };
    callers.nonAdminToken = {
      kind: 'token',
      scopes: ['read', 'write', 'traffic'],
      role: 'editor',
      headers: bearer((await mint(editorHeaders, ['read', 'write', 'traffic'])).secret)
    };
    callers.nonAdminKey = { kind: 'key', role: 'editor', headers: bearer(editorKey.body.secret) };
  });
  after(async () => {
    agent.destroy();
    await api?.stop();
  });

  const fill = (template) =>
    template
      .replace('/api/environments/:id', `/api/environments/${ids.env}`)
      .replace('/api/workspaces/:id', `/api/workspaces/${ids.ws}`)
      .replace('/api/organizations/:id', `/api/organizations/${ids.org}`)
      .replace('/api/auth/keys/:id', `/api/auth/keys/${ids.key}`)
      .replace('/api/auth/tokens/:id', `/api/auth/tokens/${ids.token}`)
      .replace(':routeId', ids.route)
      .replace(':logId', 'no-such-log')
      .replace(':principal', 'session:fuzz');

  it('every registered /api route declares a policy (deny by default otherwise)', () => {
    assert.ok(manifest, 'the API must write its route manifest (MOCKORA_ROUTE_MANIFEST)');
    assert.ok(manifest.length >= 59, `only ${manifest.length} routes`);
    const missing = manifest.filter((r) => !r.policy).map((r) => `${r.method} ${r.path}`);
    assert.deepEqual(missing, []);
  });

  it('pins the policy table (§4.5, D9, M-T1, M-T29, M-T31)', () => {
    assert.ok(manifest, 'no manifest');
    const pol = (m, p) => manifest.find((r) => r.method === m && r.path === p)?.policy;
    for (const [m, p] of [
      ['GET', '/api/auth/keys'],
      ['POST', '/api/auth/keys'],
      ['PATCH', '/api/auth/keys/:id'],
      ['DELETE', '/api/auth/keys/:id'],
      ['PUT', '/api/auth/principals/:principal'],
      ['GET', '/api/audit']
    ]) {
      assert.equal(pol(m, p).sessionOnly, true, `${m} ${p}`);
      assert.equal(pol(m, p).role, 'admin', `${m} ${p}`);
    }
    for (const [m, p] of [
      ['GET', '/api/auth/tokens'],
      ['POST', '/api/auth/tokens'],
      ['DELETE', '/api/auth/tokens/:id'],
      ['PUT', '/api/workspaces/:id/egress'],
      ['GET', '/api/environments/:id/token'],
      ['POST', '/api/workspaces'],
      ['DELETE', '/api/organizations/:id']
    ]) {
      assert.equal(pol(m, p).tokens, false, `${m} ${p}`);
    }
    const scopes = (m, p) => [...pol(m, p).scopes].sort().join(',');
    assert.equal(scopes('GET', '/api/environments'), 'read');
    assert.equal(scopes('POST', '/api/environments/:id/routes'), 'write');
    assert.equal(scopes('POST', '/api/environments/:id/verify'), 'traffic');
    assert.equal(scopes('GET', '/api/environments/:id/requests'), 'traffic');
    assert.equal(scopes('GET', '/api/environments/:id/scenarios'), 'traffic');
    assert.equal(scopes('POST', '/api/environments/:id/token/rotate'), 'traffic');
    for (const [m, p] of [
      ['DELETE', '/api/environments/:id'],
      ['DELETE', '/api/environments/:id/routes/:routeId'],
      ['DELETE', '/api/environments/:id/requests'],
      ['POST', '/api/environments/:id/scenarios/reset'],
      ['PUT', '/api/environments/:id/cassette'],
      ['DELETE', '/api/environments/:id/cassette'],
      ['DELETE', '/api/environments/:id/logs']
    ]) {
      assert.equal(scopes(m, p), 'destructive', `${m} ${p}`);
    }
    assert.equal(pol('PUT', '/api/environments/:id').refined, true);
    assert.equal(pol('POST', '/api/environments').refined, true);
  });

  /** Whether the declared policy certainly denies this caller on the canonical path. */
  function policyDenies(c, p) {
    if (p.public) return false;
    if (c.kind === 'none') return true;
    if (c.kind === 'token') {
      if (!p.tokens) return true;
      if (!p.scopes.every((s) => c.scopes.includes(s))) return true;
      return Boolean(p.role && c.role && RANK[c.role] < RANK[p.role]);
    }
    if (p.sessionOnly) return true;
    return Boolean(p.role && RANK[c.role] < RANK[p.role]);
  }

  it('canonical paths: callers the policy denies get 401 / 403', async () => {
    assert.ok(manifest, 'no manifest');
    const bad = [];
    for (const r of manifest) {
      for (const [name, c] of Object.entries(callers)) {
        if (!policyDenies(c, r.policy)) continue;
        const status = await raw(api.base, r.method, fill(r.path), c.headers);
        if (status !== 401 && status !== 403) bad.push(`${name} ${r.method} ${r.path} → ${status}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('every casing / escape / slash / dot / ;param variant gets the canonical status', async () => {
    const routes = manifest ?? routesFromSource();
    assert.ok(routes.length >= 59);
    const bad = [];
    let sent = 0;
    for (const r of routes) {
      const p = fill(r.path);
      const vs = equivalents(p, r.path);
      for (const [name, c] of Object.entries(callers)) {
        // Writes the caller may make would change state between requests;
        // they are compared only where the policy denies the caller.
        const read = r.method === 'GET';
        if (!read && !(r.policy && policyDenies(c, r.policy))) continue;
        const want = await raw(api.base, r.method, p, c.headers);
        const got = await Promise.all(vs.map((v) => raw(api.base, r.method, v, c.headers)));
        sent += vs.length;
        got.forEach((st, i) => {
          if (st !== want) bad.push(`${name} ${r.method} ${vs[i]} → ${st} (canonical ${want})`);
        });
      }
    }
    assert.ok(sent > 3000, `only ${sent} requests`);
    assert.deepEqual(bad, []);
  });

  it('encoded slash / backslash / NUL and dot-dot spellings are rejected, never served', async () => {
    const routes = manifest ?? routesFromSource();
    const bad = [];
    for (const r of routes) {
      const p = fill(r.path);
      for (const [name, c] of Object.entries(callers)) {
        const vs = rejected(p);
        const got = await Promise.all(vs.map((v) => raw(api.base, r.method, v, c.headers)));
        got.forEach((st, i) => {
          if (st !== 400 && st !== 404) bad.push(`${name} ${r.method} ${vs[i]} → ${st}`);
        });
      }
    }
    assert.deepEqual(bad, []);
  });

  it('M-T1 / M-T29 / M-T31 by hand: case variants get the canonical answer', async () => {
    const env = `/api/environments/${ids.env}`;
    for (const [m, p, c, want] of [
      ['POST', '/api/AUTH/keys', 'write', 403],
      ['POST', '/api/AUTH/tokens', 'write', 403],
      ['PUT', '/api/AUTH/principals/session:x', 'write', 403],
      ['PUT', `/api/workspaces/${ids.ws}/EGRESS`, 'write', 403],
      ['DELETE', `/api/ENVIRONMENTS/${ids.env}`, 'write', 403],
      ['DELETE', `${env}/REQUESTS`, 'write', 403],
      ['POST', `${env}/SCENARIOS/reset`, 'write', 403],
      ['PUT', `/api/Environments/${ids.env}`, 'write', 403],
      ['GET', '/api/AUTH/keys', 'read', 403],
      ['GET', '/api/Audit', 'read', 403],
      ['GET', `${env}/TOKEN`, 'read', 403],
      ['GET', `${env}/REQUESTS`, 'read', 403],
      ['GET', `${env}/LOGS`, 'read', 200], // same as /logs: read, redacted (D4)
      ['GET', '/API/environments', 'none', 401],
      ['GET', `/API/environments/${ids.env}`, 'none', 401],
      ['GET', '/api/AUTH/keys', 'nonAdminKey', 403],
      ['POST', '/api/AUTH/keys', 'nonAdminKey', 403],
      ['GET', '/API/Environments', 'read', 200],
      ['GET', '/API/HEALTH', 'none', 200]
    ]) {
      // PUT env with a traffic change needs the traffic scope
      const status =
        m === 'PUT' && p.startsWith('/api/Environments/')
          ? await rawBody(api.base, m, p, callers[c].headers, JSON.stringify({ trafficMode: 'replay' }))
          : await raw(api.base, m, p, callers[c].headers);
      assert.equal(status, want, `${c} ${m} ${p}`);
    }
    assert.equal(await raw(api.base, 'DELETE', env, callers.write.headers), 403);
    assert.equal(await raw(api.base, 'GET', '/api/environments', callers.none.headers), 401);
    const still = await json(`${api.base}${env}`, { headers: admin });
    assert.equal(still.status, 200);
  });

  it('route parameters keep their bytes (ids are not lower-cased)', async () => {
    const upper = ids.env.toUpperCase();
    const headers = callers.write.headers;
    const want = upper === ids.env ? 200 : 404;
    assert.equal(await raw(api.base, 'GET', `/API/ENVIRONMENTS/${upper}`, headers), want);
    assert.equal(await raw(api.base, 'GET', `/API/ENVIRONMENTS/${ids.env}`, headers), 200);
  });
});
