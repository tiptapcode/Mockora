/**
 * Gateway owner resolution and WebSocket upgrade proxy.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import type { EnvironmentDefinition } from '@mockora/shared';
import { WebSocket, WebSocketServer } from 'ws';
import { attachGatewayUpgrade, resolveOwner, type GatewayDeps } from './mock-gateway.js';

function listen(server: Server) {
  return new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('resolveOwner when Redis authority is on', () => {
  const env = { id: 'env-stop' } as EnvironmentDefinition;

  function deps(desired: boolean, members: Array<{ podId: string; port: number }>): GatewayDeps {
    return {
      store: { get: () => env },
      runtime: {
        status: () => ({ running: false, port: 0 }),
        isLocalOwner: () => false,
        usesSharedAuthority: true
      },
      registry: {
        podId: 'self',
        resolveAll: async () =>
          members.map((m) => ({
            environmentId: env.id,
            host: '127.0.0.1',
            port: m.port,
            podId: m.podId,
            updatedAt: new Date().toISOString()
          })),
        isDesired: async () => desired
      }
    } as unknown as GatewayDeps;
  }

  it('answers none after Stop even when a dead peer is still registered', async () => {
    const target = await resolveOwner(env.id, env, deps(false, [{ podId: 'dead', port: 1 }]));
    assert.equal(target.kind, 'none');
  });

  it('still fails over while the environment is desired and nobody is live', async () => {
    const target = await resolveOwner(env.id, env, deps(true, []));
    assert.equal(target.kind, 'gap');
    if (target.kind === 'gap') assert.equal(target.detail, 'no_live_owner');
  });

  it('proxies to a peer while the environment is desired', async () => {
    const target = await resolveOwner(env.id, env, deps(true, [{ podId: 'peer', port: 4100 }]));
    assert.equal(target.kind, 'remote');
    if (target.kind === 'remote') assert.equal(target.port, 4100);
  });
});

describe('gateway WebSocket upgrade', () => {
  it('proxies a socket on /m/:id to the mock port', async () => {
    const upstream = createServer();
    const wss = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => {
      if ((req.url ?? '').split('?')[0] !== '/socket') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send('hello-ws');
      });
    });
    const upstreamPort = await listen(upstream);
    const env = { id: 'env-ws' } as EnvironmentDefinition;
    const deps = {
      store: { get: (id: string) => (id === env.id ? env : undefined) },
      runtime: {
        status: () => ({ running: true, port: upstreamPort }),
        isLocalOwner: () => true,
        usesSharedAuthority: false
      },
      registry: { podId: 'self', resolveAll: async () => [], isDesired: async () => true }
    } as unknown as GatewayDeps;
    const gateway = createServer();
    attachGatewayUpgrade(gateway, deps);
    const gatewayPort = await listen(gateway);
    try {
      const message = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}/m/${env.id}/socket`);
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error('timed out'));
        }, 3000);
        ws.on('message', (data) => {
          clearTimeout(timer);
          ws.close();
          resolve(String(data));
        });
        ws.on('unexpected-response', (_req, res) => {
          clearTimeout(timer);
          reject(new Error(`unexpected ${res.statusCode}`));
        });
        ws.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      assert.equal(message, 'hello-ws');
    } finally {
      wss.close();
      await close(gateway);
      await close(upstream);
    }
  });

  it('returns 404 for a socket when the mock is stopped', async () => {
    const env = { id: 'env-ws-stopped' } as EnvironmentDefinition;
    const deps = {
      store: { get: (id: string) => (id === env.id ? env : undefined) },
      runtime: {
        status: () => ({ running: false, port: 0 }),
        isLocalOwner: () => false,
        usesSharedAuthority: true
      },
      registry: {
        podId: 'self',
        resolveAll: async () => [
          {
            environmentId: env.id,
            host: '127.0.0.1',
            port: 1,
            podId: 'dead',
            updatedAt: new Date().toISOString()
          }
        ],
        isDesired: async () => false
      }
    } as unknown as GatewayDeps;
    const gateway = createServer();
    attachGatewayUpgrade(gateway, deps);
    const gatewayPort = await listen(gateway);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}/m/${env.id}/socket`);
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error('timed out'));
        }, 3000);
        ws.on('unexpected-response', (_req, res) => {
          clearTimeout(timer);
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        ws.on('error', () => undefined);
      });
      assert.equal(status, 404);
    } finally {
      await close(gateway);
    }
  });
});
