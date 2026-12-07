import assert from 'node:assert/strict';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultRoute,
  type EnvironmentDefinition,
  type RequestLogEntry
} from '@mockora/shared';
import { isPrivateAddress, OPEN_EGRESS, resolveEgressTarget, type LookupFn } from './egress.js';
import { forwardRequest } from './forward.js';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';
import { closeServer as close, httpGet as get } from './http.test-util.js';

/**
 * N-1: egress tries every resolved (and policy-checked) address in turn, so
 * `localhost` reaches an IPv4-only or an IPv6-only upstream whichever family
 * the resolver lists first. N-6 and N-11 ride along.
 */

type Upstream = { server: Server; port: number; hits: string[] };

async function upstreamOn(host: '127.0.0.1' | '::1', status = 200, extra: Record<string, string> = {}): Promise<Upstream> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'text/plain', ...extra });
      res.end(`hello from ${host}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, host, () => r()));
  return { server, port: (server.address() as AddressInfo).port, hits };
}


/** localhost the way most resolvers answer it, in a chosen order. */
const v6First: LookupFn = async () => [
  { address: '::1', family: 6 },
  { address: '127.0.0.1', family: 4 }
];
const v4First: LookupFn = async () => [
  { address: '127.0.0.1', family: 4 },
  { address: '::1', family: 6 }
];

function env(port: number, partial: Partial<EnvironmentDefinition>) {
  return createDefaultEnvironment({ id: `env-n1-${port}`, port, hostname: '127.0.0.1', cors: false, ...partial });
}

async function systemLocalhostHas(address: string) {
  try {
    return (await dnsLookup('localhost', { all: true })).some((a) => a.address === address);
  } catch {
    return false;
  }
}

describe('N-1: every resolved address is tried (localhost, IPv4-only and IPv6-only upstreams)', () => {
  let v4: Upstream;
  let v6: Upstream;
  before(async () => {
    v4 = await upstreamOn('127.0.0.1');
    v6 = await upstreamOn('::1');
  });
  after(async () => {
    await close(v4.server);
    await close(v6.server);
  });

  it('resolveEgressTarget keeps every validated address, de-duplicated, in resolver order', async () => {
    const t = await resolveEgressTarget('http://localhost:1/', OPEN_EGRESS, async () => [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 }
    ]);
    assert.deepEqual(t.addresses, [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 }
    ]);
  });

  it('server mode still refuses when ANY resolved address is private (every address checked)', async () => {
    await assert.rejects(
      resolveEgressTarget('https://api.example.com/', { enforce: true, allowHosts: ['api.example.com'], allowPrivate: false }, async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.7', family: 4 }
      ]),
      (err: Error & { reason?: string }) => err.reason === 'private_address'
    );
  });

  for (const [label, lookup] of [
    ['::1 listed first', v6First],
    ['127.0.0.1 listed first', v4First]
  ] as const) {
    it(`IPv4-only upstream via localhost (${label})`, async () => {
      v4.hits.length = 0;
      const r = await forwardRequest({ targetBaseUrl: `http://localhost:${v4.port}`, path: '/x', method: 'GET', policy: OPEN_EGRESS, lookup });
      assert.equal(r.status, 200);
      assert.equal(r.body.toString(), 'hello from 127.0.0.1');
      assert.deepEqual(v4.hits, ['GET /x']);
    });
    it(`IPv6-only upstream via localhost (${label})`, async () => {
      v6.hits.length = 0;
      const r = await forwardRequest({ targetBaseUrl: `http://localhost:${v6.port}`, path: '/y', method: 'POST', body: Buffer.from('b'), policy: OPEN_EGRESS, lookup });
      assert.equal(r.status, 200);
      assert.equal(r.body.toString(), 'hello from ::1');
      assert.deepEqual(v6.hits, ['POST /y'], 'request sent exactly once');
    });
  }

  it('the system resolver for localhost reaches an IPv4-only upstream', async () => {
    const r = await forwardRequest({ targetBaseUrl: `http://localhost:${v4.port}`, path: '/sys', method: 'GET', policy: OPEN_EGRESS });
    assert.equal(r.status, 200);
  });

  it('the system resolver for localhost reaches an IPv6-only upstream', async (t) => {
    if (!(await systemLocalhostHas('::1'))) {
      t.skip('this host does not resolve localhost to ::1');
      return;
    }
    const r = await forwardRequest({ targetBaseUrl: `http://localhost:${v6.port}`, path: '/sys', method: 'GET', policy: OPEN_EGRESS });
    assert.equal(r.status, 200);
  });

  it('a closed port on every address still fails (ECONNREFUSED), after trying them all', async () => {
    const dead = await upstreamOn('127.0.0.1');
    const port = dead.port;
    await close(dead.server);
    await assert.rejects(
      forwardRequest({ targetBaseUrl: `http://localhost:${port}`, path: '/', method: 'GET', policy: OPEN_EGRESS, lookup: v6First }),
      (err: NodeJS.ErrnoException) => err.code === 'ECONNREFUSED'
    );
  });

  for (const which of ['v4', 'v6'] as const) {
    it(`desktop proxy to http://localhost reaches an ${which === 'v4' ? 'IPv4' : 'IPv6'}-only upstream`, async () => {
      const port = await freePort();
      const up = which === 'v4' ? v4 : v6;
      up.hits.length = 0;
      const s = new MockServer(env(port, { proxy: { enabled: true, upstreamBaseUrl: `http://localhost:${up.port}` } }), {
        lookup: which === 'v4' ? v6First : v4First,
        loopbackOnly: true
      });
      await s.start();
      try {
        const r = await get(port, '/dev-server');
        assert.equal(r.status, 200);
        assert.equal(r.body, `hello from ${which === 'v4' ? '127.0.0.1' : '::1'}`);
        assert.deepEqual(up.hits, ['GET /dev-server']);
      } finally {
        await s.stop();
      }
    });

    it(`desktop callbacks to http://localhost reach an ${which === 'v4' ? 'IPv4' : 'IPv6'}-only target and are logged`, async () => {
      const up = which === 'v4' ? v4 : v6;
      up.hits.length = 0;
      const cbPort = await freePort();
      const logs: RequestLogEntry[] = [];
      const s = new MockServer(
        env(cbPort, {
          routes: [createDefaultRoute({ method: 'GET', path: '/hook' })],
          callbacks: [
            { id: 'cb1', name: 'cb', method: 'POST', uri: `http://localhost:${up.port}/cb`, headers: [], body: '{}', delayMs: 0, enabled: true }
          ]
        }),
        { lookup: which === 'v4' ? v6First : v4First, loopbackOnly: true }
      );
      s.onLog((e) => logs.push(e));
      await s.start();
      try {
        assert.equal((await get(cbPort, '/hook')).status, 200);
        for (let i = 0; i < 50 && !logs.some((l) => l.mode === 'callback'); i++) await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(up.hits, ['POST /cb']);
        const cb = logs.find((l) => l.mode === 'callback')!;
        assert.equal(cb.statusCode, 200);
        assert.equal(cb.error, undefined);
      } finally {
        await s.stop();
      }
    });
  }
});

describe('N-11: callback failures are logged and surfaced, redirects are not followed', () => {
  it('a 302 is reported as redirect_not_followed, a refused connection as an error, both as callback logs + warnings', async () => {
    const port = await freePort();
    const redirect = await upstreamOn('127.0.0.1', 302, { location: 'http://169.254.169.254/latest' });
    const dead = await upstreamOn('127.0.0.1');
    const deadPort = dead.port;
    await close(dead.server);
    const warnings: string[] = [];
    const logs: RequestLogEntry[] = [];
    const s = new MockServer(
      env(port, {
        routes: [createDefaultRoute({ method: 'GET', path: '/hook' })],
        callbacks: [
          { id: 'r', name: 'redir', method: 'POST', uri: `http://127.0.0.1:${redirect.port}/r`, headers: [], body: '{}', delayMs: 0, enabled: true },
          { id: 'd', name: 'dead', method: 'POST', uri: `http://127.0.0.1:${deadPort}/d`, headers: [], body: '{}', delayMs: 0, enabled: true }
        ]
      }),
      { onWarning: (code, msg) => warnings.push(`${code}: ${msg}`) }
    );
    s.onLog((e) => logs.push(e));
    await s.start();
    try {
      assert.equal((await get(port, '/hook')).status, 200);
      for (let i = 0; i < 50 && logs.filter((l) => l.mode === 'callback').length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      const cbs = logs.filter((l) => l.mode === 'callback');
      const r = cbs.find((l) => l.path.endsWith('/r'))!;
      const d = cbs.find((l) => l.path.endsWith('/d'))!;
      assert.equal(r.statusCode, 302);
      assert.match(r.error ?? '', /^redirect_not_followed/);
      assert.deepEqual(redirect.hits, ['POST /r'], 'Location was not followed');
      assert.equal(d.statusCode, 0);
      assert.match(d.error ?? '', /ECONNREFUSED/);
      assert.equal(warnings.filter((w) => w.startsWith('callback_failed')).length, 2);
      assert.ok(s.getLogs().some((l) => l.mode === 'callback'), 'kept in the log buffer (GET /logs, Studio)');
    } finally {
      await s.stop();
      await close(redirect.server);
    }
  });
});

describe('D-7 / N-6: IANA special-purpose IPv6 and IPv4 ranges are never public', () => {
  it('every IPv6 special-purpose range is non-public (independent of ipaddr.js range names)', () => {
    for (const ip of [
      '100::1', '100::', '100::ffff:ffff:ffff:ffff', // discard-only 100::/64
      '100:0:0:1::1', // dummy prefix
      '::', '::1', '::2', '00ff::1', '::ffff:0:0:7f00:1', '::7f00:1', '::a9fe:a9fe', // ::/8
      '64:ff9b::7f00:1', '64:ff9b:1::1',
      '2001::1', '2001:2::1', '2001:10::1', '2001:20::1', '2001:1::1',
      '2001:db8::1', '3fff::1', '2002:7f00:1::1', '5f00::1',
      'fc00::1', 'fd12::1', 'fec0::1', 'fe80::1', 'ff02::1'
    ]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    // just outside the blocked ranges stays public
    for (const ip of ['100:0:0:2::1', '101::1', '2001:200::1', '2001:db9::1', '4000::1']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });

  it('every IPv4 special-purpose range is non-public', () => {
    for (const ip of [
      '0.1.2.3', '10.1.1.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.0.0.8',
      '192.0.2.1', '192.31.196.1', '192.52.193.1', '192.88.99.1', '192.168.1.1', '198.18.0.1',
      '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255'
    ]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '100.128.0.1']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });
});

describe('N-6: ::/8 is never public', () => {
  it('classifies ::ffff:0:0:7f00:1 and other ::/8 forms as private, keeps real unicast public', () => {
    for (const ip of ['::ffff:0:0:7f00:1', '::ffff:0:0:a9fe:a9fe', '0:0:0:1:0:0:7f00:1', '::7f00:1', '::1', '::', '00ff::1']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '93.184.216.34']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });
});
