import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { describe, it } from 'node:test';
import { createDefaultEnvironment } from '@mockora/shared';
import { MockServer, resolveBindHost } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

/** First non-internal IPv4 address of this host, if any. */
function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

function canConnect(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const s = connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1500, () => done(false));
  });
}

describe('D-2: desktop/local bind policy', () => {
  it('resolveBindHost: loopback-only overrides wildcard and LAN hosts, keeps loopback', () => {
    const lo = { loopbackOnly: true };
    assert.deepEqual(resolveBindHost('0.0.0.0', lo), { host: '127.0.0.1', overridden: true });
    assert.deepEqual(resolveBindHost('', lo), { host: '127.0.0.1', overridden: true });
    assert.deepEqual(resolveBindHost(undefined, lo), { host: '127.0.0.1', overridden: true });
    assert.deepEqual(resolveBindHost('::', lo), { host: '127.0.0.1', overridden: true });
    assert.deepEqual(resolveBindHost('192.168.1.20', lo), { host: '127.0.0.1', overridden: true });
    assert.deepEqual(resolveBindHost('127.0.0.1', lo), { host: '127.0.0.1', overridden: false });
    assert.deepEqual(resolveBindHost('127.0.0.2', lo), { host: '127.0.0.2', overridden: false });
    assert.deepEqual(resolveBindHost('::1', lo), { host: '::1', overridden: false });
    assert.deepEqual(resolveBindHost('localhost', lo), { host: 'localhost', overridden: false });
    // explicit opt-in, and server mode, keep the configured host
    assert.deepEqual(resolveBindHost('0.0.0.0', { loopbackOnly: true, allowLanBind: true }), {
      host: '0.0.0.0',
      overridden: false
    });
    assert.deepEqual(resolveBindHost('0.0.0.0', {}), { host: '0.0.0.0', overridden: false });
    assert.deepEqual(resolveBindHost(undefined, {}), { host: '0.0.0.0', overridden: false });
  });

  it('X40: a loopback-only mock with hostname 0.0.0.0 listens on 127.0.0.1 only', async () => {
    const port = await freePort();
    const warnings: string[] = [];
    const server = new MockServer(
      createDefaultEnvironment({ id: 'env-bind', name: 'Bind', port: port, hostname: '0.0.0.0' }),
      { loopbackOnly: true, onWarning: (code) => warnings.push(code) }
    );
    await server.start();
    try {
      assert.equal(server.bindAddress, '127.0.0.1');
      assert.deepEqual(warnings, ['bind_loopback']);
      assert.equal(await canConnect('127.0.0.1', port), true);
      const lan = lanAddress();
      if (lan) assert.equal(await canConnect(lan, port), false, `reachable on ${lan}`);
    } finally {
      await server.stop();
    }
    assert.equal(server.bindAddress, null);
  });
});
