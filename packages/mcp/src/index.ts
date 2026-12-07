import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MockoraClient } from './client.js';
import { loadConfig } from './config.js';
import { McpToolError } from './errors.js';
import { createServer } from './server.js';
import { MCP_VERSION } from './version.js';

/** stdout is the MCP channel: every human message goes to stderr. */
const say = (msg: string) => process.stderr.write(`[mockora-mcp] ${msg}\n`);

async function main() {
  const config = await loadConfig();
  const client = new MockoraClient(config);
  say(`@mockora/mcp ${MCP_VERSION} → ${config.apiUrl} (token: ${config.tokenSource === 'none' ? 'none' : config.tokenSource})`);
  if (config.configProblem) say(`error ${String(config.configProblem.details.reason ?? config.configProblem.code)}: ${config.configProblem.message}`);

  // §3: report mode, API version and scopes; an incompatible major is fatal (M-T21)
  try {
    const health = await client.ensureCompatible();
    let scopes = 'unknown';
    try {
      const auth = await client.authStatus();
      scopes = auth.token ? auth.token.scopes.join(',') : `none (role ${auth.effectiveRole ?? 'anonymous'})`;
    } catch (err) {
      scopes = err instanceof McpToolError ? `unavailable (${err.code})` : 'unavailable';
    }
    say(`connected: ${health.runtime ?? 'server'} mode, API ${health.apiVersion}, scopes ${scopes}`);
    // N8: the no-token hint for the mode that answered
    if (!config.token && config.tokenProblem) say((await client.modeAware(config.tokenProblem)).message);
  } catch (err) {
    if (err instanceof McpToolError && err.code === 'api_version_unsupported') {
      say(`error api_version_unsupported: ${err.message}`);
      process.exit(2);
    }
    // api_unreachable: keep serving; each tool call reports it (desktop may start later)
    say(err instanceof Error ? client.scrub(err.message) : String(err));
    if (!config.configProblem && !config.token && config.tokenProblem) say((await client.modeAware(config.tokenProblem)).message);
  }

  const server = createServer(client);
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  say(`fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
