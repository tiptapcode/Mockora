import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildCurlCommand, joinUrl } from './curl.js';

/** Built at runtime: no token-shaped literal in git. */
const KEY = ['mkr', Math.random().toString(36).slice(2, 10)].join('_');

describe('curl helpers', () => {
  it('builds GET curl without body', () => {
    const cmd = buildCurlCommand({
      method: 'GET',
      url: 'http://127.0.0.1:3000/m/env/health'
    });
    assert.match(cmd, /^curl -sS -i -X GET/);
    assert.match(cmd, /health/);
    assert.doesNotMatch(cmd, /-d /);
  });

  it('adds Authorization and JSON body for POST', () => {
    const cmd = buildCurlCommand({
      method: 'POST',
      url: 'http://127.0.0.1:3000/m/env/v1/orders',
      body: '{"amount":1}',
      auth: true
    });
    assert.match(cmd, /-X POST/);
    // U8: a placeholder the shell fills in, never the real key
    assert.ok(cmd.includes('-H "Authorization: Bearer $MOCKORA_TOKEN"'));
    assert.ok(!cmd.includes(KEY));
    assert.match(cmd, /Content-Type: application\/json/);
    assert.match(cmd, /-d '\{"amount":1\}'/);
  });

  it('uses websocat for WS methods', () => {
    const cmd = buildCurlCommand({
      method: 'WS',
      url: 'http://127.0.0.1:4010/ws'
    });
    assert.equal(cmd, `websocat 'ws://127.0.0.1:4010/ws'`);
  });

  it('joinUrl combines base, prefix, and path', () => {
    assert.equal(
      joinUrl('http://127.0.0.1:3000/m/e1', '/health', '/api'),
      'http://127.0.0.1:3000/m/e1/api/health'
    );
    assert.equal(
      joinUrl('http://127.0.0.1:4010/', 'ping'),
      'http://127.0.0.1:4010/ping'
    );
  });
});

describe('U8: curl never carries the real bearer', () => {
  it('replaces any Authorization header with the placeholder', () => {
    const cmd = buildCurlCommand({ method: 'GET', url: 'http://x/a', headers: { authorization: `Bearer ${KEY}` }, auth: true });
    assert.ok(!cmd.includes(KEY));
    assert.equal(cmd.match(/Authorization/gi)?.length, 1);
  });
  it('adds no auth header when none is needed', () => {
    assert.ok(!buildCurlCommand({ method: 'GET', url: 'http://x/a' }).includes('Authorization'));
  });
});
