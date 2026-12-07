import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EnvironmentDefinition, RuntimeStatus } from '@mockora/shared';
import { z } from 'zod';
import type { MockoraClient } from '../client.js';
import { McpToolError } from '../errors.js';
import { redactUrl } from '@mockora/shared';
import { defineTool, environmentId, envPath, expectedVersion } from './common.js';
import { readEnv } from './model.js';

/** What rotate_env_token tells the agent to pass on to the user. */
export const ROTATE_IN_STUDIO_MESSAGE =
  'Environment tokens are rotated in Studio, not through MCP. Ask the user to open the environment in Studio, go to its Settings tab, and click Rotate env token in the Cassette row. Studio shows the new token once, in a notice, so they can store it in their own secrets (CI, .env). Nothing was changed; the current token still works.';

type PutEnvResult = { environment: EnvironmentDefinition; status?: RuntimeStatus; runtime?: Record<string, unknown> };

const targetUrl = z
  .string()
  .describe('Upstream base URL for RECORD, e.g. https://api.example.com. The server checks the workspace egress allow-list.');

function trafficView(body: PutEnvResult) {
  return {
    environmentId: body.environment.id,
    version: body.environment.version,
    trafficMode: body.environment.trafficMode,
    cassetteTargetBaseUrl: redactUrl(body.environment.cassetteTargetBaseUrl),
    runtime: body.runtime ?? null
  };
}

export function registerTrafficTools(server: McpServer, client: MockoraClient) {
  defineTool(
    server,
    client,
    'set_traffic_mode',
    {
      title: 'Set traffic mode',
      summary: 'Set mock, record or replay for unmatched traffic. record needs a target (pass targetBaseUrl or set it first). Changing mode resets the replay session.',
      scope: 'traffic',
      input: {
        environmentId,
        expectedVersion,
        mode: z.enum(['mock', 'record', 'replay']),
        targetBaseUrl: targetUrl.optional()
      }
    },
    async ({ environmentId, expectedVersion, mode, targetBaseUrl }, { api }) => {
      if (mode === 'record' && !targetBaseUrl) {
        const { environment } = await readEnv(api, environmentId);
        if (!environment.cassetteTargetBaseUrl) {
          throw new McpToolError('validation_failed', 'record needs a target: pass targetBaseUrl or call set_cassette_target first');
        }
      }
      const { body } = await api.put<PutEnvResult>(envPath(environmentId), {
        body: { trafficMode: mode, ...(targetBaseUrl !== undefined ? { cassetteTargetBaseUrl: targetBaseUrl } : {}) },
        ifMatch: expectedVersion
      });
      return trafficView(body);
    }
  );

  defineTool(
    server,
    client,
    'set_cassette_target',
    {
      title: 'Set cassette target',
      summary: 'Set the upstream base URL that RECORD forwards to. A host off the allow-list, or a private/metadata address, fails with egress_denied.',
      scope: 'traffic',
      input: { environmentId, expectedVersion, targetBaseUrl: targetUrl.describe('Upstream base URL; empty string clears it') }
    },
    async ({ environmentId, expectedVersion, targetBaseUrl }, { api }) => {
      const { body } = await api.put<PutEnvResult>(envPath(environmentId), {
        body: { cassetteTargetBaseUrl: targetBaseUrl },
        ifMatch: expectedVersion
      });
      return trafficView(body);
    }
  );

  // Decision 11 follow-up: rotating here killed the old token while nobody
  // could read the new one (CI broke until someone rotated in Studio). The
  // tool keeps its name so the tool list stays stable, but it only refuses:
  // no API call, no state change.
  defineTool(
    server,
    client,
    'rotate_env_token',
    {
      title: 'Rotate environment token (in Studio only)',
      summary:
        'Does not rotate. Environment tokens are rotated in Studio (the environment\'s Settings tab, Cassette row, Rotate env token), which shows the new token once to the user in a notice. Always returns the error rotate_in_studio; makes no change.',
      scope: 'read',
      local: true,
      readOnly: true,
      idempotent: true,
      input: { environmentId }
    },
    async ({ environmentId }) => {
      throw new McpToolError('rotate_in_studio', ROTATE_IN_STUDIO_MESSAGE, {
        reason: 'rotate_in_studio',
        environmentId,
        where: "Studio: the environment's Settings tab → Cassette row → Rotate env token",
        changed: false
      });
    }
  );
}
