import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatVerifyResult, parseVerifyArgs, UsageError } from '../dist/verify.js';

describe('mockora verify argument parsing (CV-5 / V7)', () => {
  it('maps flags onto a verify request', () => {
    const parsed = parseVerifyArgs(
      [
        '--env', 'env-1', '--method', 'post', '--path', '/pay', '--exactly', '1',
        '--header', 'X-Trace: abc', '--query', 'page=2', '--body-json-path', '$.amount == 10',
        '--matched-by', 'route', '--allow-restored', '--api', 'http://api.test/'
      ],
      {}
    );
    assert.equal(parsed.env, 'env-1');
    assert.equal(parsed.api, 'http://api.test');
    assert.deepEqual(parsed.request, {
      method: 'POST',
      path: '/pay',
      headers: { 'x-trace': 'abc' },
      query: { page: '2' },
      body: { jsonPath: '$.amount == 10' },
      matchedBy: 'route',
      allowRestored: true,
      count: { exactly: 1 }
    });
  });

  it('reads the API URL and key from the environment', () => {
    const parsed = parseVerifyArgs(['--env', 'e'], {
      MOCKORA_API_URL: 'http://from-env:4000',
      MOCKORA_API_KEY: 'k'
    });
    assert.equal(parsed.api, 'http://from-env:4000');
    assert.equal(parsed.key, 'k');
  });

  it('rejects bad input with a usage error (exit code 2)', () => {
    assert.throws(() => parseVerifyArgs(['--path', '/x'], {}), UsageError);
    assert.throws(() => parseVerifyArgs(['--env', 'e', '--header', 'novalue'], {}), UsageError);
    assert.throws(() => parseVerifyArgs(['--env', 'e', '--bogus'], {}), UsageError);
    assert.throws(() => parseVerifyArgs(['--env', 'e', '--at-least', 'x'], {}), UsageError);
  });

  it('formats a failed check with near-misses for CI logs', () => {
    const text = formatVerifyResult({
      ok: false,
      epoch: 'e',
      expected: { exactly: 1 },
      actualCount: 2,
      indeterminateCount: 0,
      source: 'journal',
      matches: [],
      nearMisses: [
        {
          entry: { timestamp: 't', method: 'GET', url: '/x', status: 200 },
          matchedFields: 1,
          failedFields: ['method']
        }
      ]
    });
    assert.match(text, /✘ expected exactly 1, got 2/);
    assert.match(text, /near-miss .*differs in: method/);
  });
});
