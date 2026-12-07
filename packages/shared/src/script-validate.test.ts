import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_FORWARD_MUTATE_TEMPLATE,
  DEFAULT_SCRIPT_TEMPLATE
} from './index.js';
import {
  normalizeHandlerSource,
  validateHandlerScript
} from './script-validate.js';

describe('script-validate', () => {
  it('accepts DEFAULT_SCRIPT_TEMPLATE', () => {
    const result = validateHandlerScript(DEFAULT_SCRIPT_TEMPLATE);
    assert.equal(result.ok, true);
  });

  it('accepts DEFAULT_FORWARD_MUTATE_TEMPLATE', () => {
    const result = validateHandlerScript(DEFAULT_FORWARD_MUTATE_TEMPLATE);
    assert.equal(result.ok, true);
  });

  it('normalizes export default like the worker', () => {
    const n = normalizeHandlerSource(
      'export default async function handler(event, context) { return {}; }'
    );
    assert.match(n, /^async function handler/);
    assert.doesNotMatch(n, /export default/);
  });

  it('rejects empty source', () => {
    const result = validateHandlerScript('   ');
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /empty/i);
  });

  it('rejects missing handler', () => {
    const result = validateHandlerScript('const x = 1;');
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /Missing handler/);
  });

  it('rejects syntax errors', () => {
    const result = validateHandlerScript(
      'export default async function handler(event, context) { return {; }'
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.message.length > 0);
  });

  it('accepts const handler assignment', () => {
    const result = validateHandlerScript(
      'const handler = async (event, context) => ({ statusCode: 200, body: {} });'
    );
    assert.equal(result.ok, true);
  });
});
