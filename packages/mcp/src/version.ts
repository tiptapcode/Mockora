/** This server's own version (replaced at build time is not needed: read from package.json). */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function readVersion(): string {
  for (const rel of ['../package.json', './package.json']) {
    try {
      const pkg = require(rel) as { name?: string; version?: string };
      if (pkg.name === '@mockora/mcp' && pkg.version) return pkg.version;
    } catch {
      /* try the next location (src/ vs dist/) */
    }
  }
  return '0.0.0';
}

export const MCP_VERSION = readVersion();
/** §3: the API contract major this server speaks. */
export const SUPPORTED_API_MAJOR = 1;
