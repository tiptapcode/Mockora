import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  EgressDeniedError,
  hostAllowed,
  isPrivateAddress,
  resolveEgressTarget,
  type EgressPolicy
} from './egress.js';
import { forwardRequest } from './forward.js';

const strict: EgressPolicy = { enforce: true, allowHosts: ['api.example.com'], allowPrivate: false };

describe('egress policy (A4)', () => {
  it('classifies private, loopback, link-local, CGNAT, ULA and metadata ranges', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd00:ec2::254',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      '2002:a9fe:a9fe::1'
    ]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });

  it('D-7: IPv6 forms that embed or translate IPv4 are never public (ipaddr.js)', () => {
    for (const ip of [
      // SIIT ::ffff:0:0:0/96 (QA probe reached the connect step with this one)
      '::ffff:0:7f00:1',
      '::ffff:0:a9fe:a9fe',
      '[::ffff:0:7f00:1]',
      // Teredo 2001::/32
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      '2001::1',
      // NAT64 local-use 64:ff9b:1::/48 and well-known 64:ff9b::/96 (even with a public v4)
      '64:ff9b:1::a9fe:a9fe',
      '64:ff9b:1::7f00:1',
      '64:ff9b::808:808',
      // IPv4-mapped / -compatible carrying a public v4 are still denied
      '::ffff:8.8.8.8',
      '::7f00:1',
      '::808:808',
      // 6to4 with a public v4, deprecated site-local, discard, ORCHIDv2, benchmarking
      '2002:808:808::1',
      'fec0::1',
      '100::1',
      '2001:20::1',
      '2001:2::1',
      // IPv4 special ranges
      '255.255.255.255',
      '198.18.0.1',
      '192.0.0.8',
      '192.88.99.1',
      '240.0.0.1',
      '224.0.0.251',
      // zone ids and garbage
      'fe80::1%eth0',
      'not-an-ip',
      '1.2.3',
      ''
    ]) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['1.1.1.1', '[2606:4700:4700::1111]', '2a00:1450:4001:80b::200e']) {
      assert.equal(isPrivateAddress(ip), false, ip);
    }
  });

  it('D-7: a RECORD target written as an IPv4-embedding IPv6 literal is refused before connecting', async () => {
    for (const host of ['[::ffff:0:7f00:1]', '[64:ff9b:1::a9fe:a9fe]', '[2001::a9fe:a9fe]']) {
      await assert.rejects(
        resolveEgressTarget(`http://${host}/x`, {
          enforce: true,
          allowHosts: [new URL(`http://${host}/`).hostname.replace(/^\[|\]$/g, '')],
          allowPrivate: false
        }),
        (err: unknown) => err instanceof EgressDeniedError && err.reason === 'private_address',
        host
      );
    }
  });

  it('matches allow-list entries exactly or by *.suffix', () => {
    assert.equal(hostAllowed('api.example.com', ['api.example.com']), true);
    assert.equal(hostAllowed('evil.com', ['api.example.com']), false);
    assert.equal(hostAllowed('a.example.com', ['*.example.com']), true);
    assert.equal(hostAllowed('example.com', ['*.example.com']), false);
    assert.equal(hostAllowed('notexample.com', ['*.example.com']), false);
  });

  it('X38: empty allow-list denies; host not on the list is denied', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await assert.rejects(
      resolveEgressTarget('https://api.example.com/x', { ...strict, allowHosts: [] }, lookup),
      (e: unknown) => e instanceof EgressDeniedError && e.reason === 'not_allow_listed'
    );
    await assert.rejects(
      resolveEgressTarget('https://other.example.net/x', strict, lookup),
      (e: unknown) => e instanceof EgressDeniedError && e.reason === 'not_allow_listed'
    );
  });

  it('X19: private or metadata targets are blocked even when allow-listed', async () => {
    await assert.rejects(
      resolveEgressTarget(
        'http://169.254.169.254/latest/meta-data',
        { ...strict, allowHosts: ['169.254.169.254'] }
      ),
      (e: unknown) => e instanceof EgressDeniedError && e.reason === 'private_address'
    );
    const lookup = async () => [{ address: '10.0.0.5', family: 4 }];
    await assert.rejects(
      resolveEgressTarget('https://api.example.com/', strict, lookup),
      (e: unknown) => e instanceof EgressDeniedError && e.reason === 'private_address'
    );
  });

  it('rejects non-http schemes', async () => {
    await assert.rejects(
      resolveEgressTarget('file:///etc/passwd', { enforce: false, allowHosts: [], allowPrivate: true }),
      (e: unknown) => e instanceof EgressDeniedError && e.reason === 'scheme'
    );
  });

  it('MOCKORA_ALLOW_PRIVATE_EGRESS (allowPrivate) lifts the private-range block only', async () => {
    const lookup = async () => [{ address: '10.0.0.5', family: 4 }];
    const r = await resolveEgressTarget(
      'https://api.example.com/',
      { ...strict, allowPrivate: true },
      lookup
    );
    assert.equal(r.address, '10.0.0.5');
  });
});

describe('X39: DNS is resolved once and the connection uses the pinned IP', () => {
  let server: Server;
  let port = 0;
  let hits = 0;
  before(async () => {
    server = createServer((_req, res) => {
      hits += 1;
      res.end('pinned');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  it('second resolution (rebinding) is never consulted', async () => {
    let calls = 0;
    const lookup = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '10.9.9.9', family: 4 }];
    };
    const res = await forwardRequest({
      targetBaseUrl: `http://rebind.test:${port}`,
      path: '/x',
      method: 'GET',
      policy: { enforce: true, allowHosts: ['rebind.test'], allowPrivate: true },
      lookup
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.toString(), 'pinned');
    assert.equal(calls, 1);
    assert.equal(hits, 1);
  });
});
