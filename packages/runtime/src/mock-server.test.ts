import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createDefaultEnvironment, createDefaultRoute, createDefaultResponse } from '@mockora/shared';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

describe('MockServer HTTP', () => {
  let port = 0;
  let server: MockServer;

  before(async () => {
    port = await freePort();
    const env = createDefaultEnvironment({
      name: 'Test mock',
      port,
      hostname: '127.0.0.1',
      routes: [
        createDefaultRoute({
          method: 'GET',
          path: '/health',
          responses: [
            createDefaultResponse({
              body: JSON.stringify({ ok: true, service: 'test' })
            })
          ]
        }),
        createDefaultRoute({
          method: 'GET',
          path: '/greet/:name',
          responses: [
            createDefaultResponse({
              // Single quotes inside Handlebars so JSON stays valid
              body: `{"hello":"{{urlParam 'name'}}"}`
            })
          ]
        }),
        createDefaultRoute({
          method: 'POST',
          path: '/echo',
          responses: [
            createDefaultResponse({
              body: `{"youSent":"{{bodyParam 'msg'}}"}`
            })
          ]
        }),
        createDefaultRoute({
          method: 'GET',
          path: '/branch',
          responses: [
            createDefaultResponse({
              label: 'vip',
              isDefault: false,
              body: JSON.stringify({ tier: 'vip' }),
              rules: [
                {
                  id: 'r1',
                  target: 'query',
                  modifier: 'tier',
                  operator: 'equals',
                  value: 'vip'
                }
              ]
            }),
            createDefaultResponse({
              label: 'std',
              isDefault: true,
              body: JSON.stringify({ tier: 'std' })
            })
          ]
        })
      ]
    });
    server = new MockServer(env);
    await server.start();
  });

  after(async () => {
    await server.stop();
  });

  it('serves static health', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  });

  it('templates url params', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/greet/Ada`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { hello: 'Ada' });
  });

  it('templates body params', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg: 'hi' })
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { youSent: 'hi' });
  });

  it('selects response by query rule', async () => {
    const vip = await fetch(`http://127.0.0.1:${port}/branch?tier=vip`);
    assert.deepEqual(await vip.json(), { tier: 'vip' });
    const std = await fetch(`http://127.0.0.1:${port}/branch`);
    assert.deepEqual(await std.json(), { tier: 'std' });
  });

  it('records request logs', async () => {
    await fetch(`http://127.0.0.1:${port}/health`);
    const logs = server.getLogs();
    assert.ok(logs.length >= 1);
    assert.ok(logs.some((l) => l.path.includes('/health')));
  });
});
