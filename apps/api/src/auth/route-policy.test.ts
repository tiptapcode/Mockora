import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import { canonicalizeApiPaths, installRoutePolicies, policy } from './route-policy.js';

async function serve(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

describe('route policy registration (N1 / N2 default deny)', () => {
  it('an /api route without a policy is denied: 500 in tests, 403 at runtime', async () => {
    const app = express();
    const routes = installRoutePolicies(app, () => (_req, _res, next) => next());
    app.use(canonicalizeApiPaths(routes));
    app.get('/api/nopolicy', (_req, res) => res.json({ ok: true }));
    app.get('/api/withpolicy', policy({ public: true }), (_req, res) => res.json({ ok: true }));
    const { base, close } = await serve(app);
    try {
      const prev = process.env.MOCKORA_ROUTE_POLICY_STRICT;
      process.env.MOCKORA_ROUTE_POLICY_STRICT = '1';
      assert.equal((await fetch(`${base}/api/nopolicy`)).status, 500);
      delete process.env.MOCKORA_ROUTE_POLICY_STRICT;
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      assert.equal((await fetch(`${base}/api/nopolicy`)).status, 403);
      process.env.NODE_ENV = prevEnv;
      if (prev !== undefined) process.env.MOCKORA_ROUTE_POLICY_STRICT = prev;
      assert.equal((await fetch(`${base}/api/withpolicy`)).status, 200);
      assert.equal((await fetch(`${base}/API/WithPolicy`)).status, 200);
      assert.deepEqual(
        routes.map((r) => [r.method, r.path, Boolean(r.policy)]),
        [
          ['GET', '/api/nopolicy', false],
          ['GET', '/api/withpolicy', true]
        ]
      );
    } finally {
      await close();
    }
  });

  it('a policy handler used without the wrapper fails closed', async () => {
    const app = express();
    app.get('/api/x', policy({ public: true }), (_req, res) => res.json({ ok: true }));
    const { base, close } = await serve(app);
    try {
      assert.equal((await fetch(`${base}/api/x`)).status, 500);
    } finally {
      await close();
    }
  });
});
