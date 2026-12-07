import { defineConfig } from 'tsup';

/**
 * M1: one self-contained ESM bundle. `@mockora/shared` is bundled in; only
 * the public npm dependencies (MCP SDK, zod) stay external.
 */
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  bundle: true,
  noExternal: [/^@mockora\//],
  external: ['@modelcontextprotocol/sdk', 'zod'],
  clean: true,
  dts: false,
  sourcemap: false,
  banner: { js: '#!/usr/bin/env node' }
});
