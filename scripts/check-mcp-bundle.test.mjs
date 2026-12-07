#!/usr/bin/env node
/** §10 / M-T22: the bundle checker flags runtime imports, not strings. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findInternalImports } from './check-mcp-bundle.mjs';

describe('check-mcp-bundle', () => {
  it('finds static, dynamic and require imports of @mockora/*', () => {
    const src = [
      'import { x } from "@mockora/shared";',
      "const y = await import('@mockora/runtime');",
      "const z = require('@mockora/cli/x');",
      "import '@mockora/side-effect';"
    ].join('\n');
    assert.deepEqual(findInternalImports(src), ['@mockora/shared', '@mockora/runtime', '@mockora/cli/x', '@mockora/side-effect']);
  });

  it('ignores plain strings and the public SDK', () => {
    const src = [
      'const name = "@mockora/mcp";',
      'say(`@mockora/mcp ${v}`);',
      'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";'
    ].join('\n');
    assert.deepEqual(findInternalImports(src), []);
  });
});
