import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EnvironmentDefinition, RuntimeStatus } from '@mockora/shared';
import { z } from 'zod';
import type { MockoraClient } from '../client.js';
import { McpToolError } from '../errors.js';
import { confirm, defineTool, environmentId, envPath, expectedVersion, id } from './common.js';
import { readEnv } from './model.js';

type CassetteView = { stats: { entries: number; bytes: number }; session: { epoch: string } | null; trafficMode: string };

function cassetteResult(environmentId: string, body: CassetteView) {
  return { environmentId, entries: body.stats.entries, bytes: body.stats.bytes, session: body.session ? { epoch: body.session.epoch } : null };
}

export function registerDestructiveTools(server: McpServer, client: MockoraClient) {
  defineTool(
    server,
    client,
    'delete_environment',
    {
      title: 'Delete environment',
      summary: 'Delete an environment, its routes and its cassette.',
      scope: 'destructive',
      input: { environmentId, expectedVersion, confirm }
    },
    async ({ environmentId, expectedVersion }, { api }) => {
      await api.del(envPath(environmentId), { ifMatch: expectedVersion });
      return { environmentId, deleted: true, cassetteDeleted: true };
    }
  );

  defineTool(
    server,
    client,
    'delete_route',
    {
      title: 'Delete route',
      summary: 'Delete one route.',
      scope: 'destructive',
      input: { environmentId, routeId: id('Route'), expectedVersion, confirm }
    },
    async ({ environmentId, routeId, expectedVersion }, { api }) => {
      const { body } = await api.del<EnvironmentDefinition>(envPath(environmentId, `/routes/${encodeURIComponent(routeId)}`), {
        ifMatch: expectedVersion
      });
      return { environmentId, routeId, deleted: true, version: body?.version ?? null };
    }
  );

  defineTool(
    server,
    client,
    'delete_folder',
    {
      title: 'Delete folder',
      summary: 'Delete a folder. Its routes are kept and moved to ungrouped.',
      scope: 'destructive',
      input: { environmentId, folderId: id('Folder'), expectedVersion, confirm }
    },
    async ({ environmentId, folderId, expectedVersion }, { api }) => {
      const { environment } = await readEnv(api, environmentId);
      if (!environment.folders.some((f) => f.id === folderId)) {
        throw new McpToolError('not_found', `Folder ${folderId} is not in environment ${environmentId}`);
      }
      const moved = environment.routes.filter((r) => r.folderId === folderId).map((r) => r.id);
      const { body } = await api.put<{ environment: EnvironmentDefinition; status?: RuntimeStatus }>(envPath(environmentId), {
        body: {
          folders: environment.folders.filter((f) => f.id !== folderId),
          routes: environment.routes.map((r) => (r.folderId === folderId ? { ...r, folderId: null } : r))
        },
        ifMatch: expectedVersion
      });
      return {
        environmentId,
        folderId,
        deleted: true,
        movedToUngrouped: moved,
        note: `${moved.length} route(s) moved to ungrouped; no route was deleted.`,
        version: body.environment.version
      };
    }
  );

  defineTool(
    server,
    client,
    'clear_cassette',
    {
      title: 'Clear cassette',
      summary: 'Remove every recorded entry (also resets the replay session, SS-2).',
      scope: 'destructive',
      input: { environmentId, confirm }
    },
    async ({ environmentId }, { api }) => {
      const { body } = await api.del<CassetteView>(envPath(environmentId, '/cassette'));
      return { ...cassetteResult(environmentId, body), cleared: true };
    }
  );

  defineTool(
    server,
    client,
    'replace_cassette',
    {
      title: 'Replace cassette',
      summary: 'Upload a whole cassette document ({ version: 1, interactions: [...] }); validated and size-capped by the server (SEC-4). Resets the replay session.',
      scope: 'destructive',
      input: {
        environmentId,
        cassette: z.union([z.string(), z.record(z.string(), z.unknown())]).describe('Cassette document (object or JSON string)'),
        confirm
      }
    },
    async ({ environmentId, cassette }, { api }) => {
      let doc: unknown = cassette;
      if (typeof doc === 'string') {
        try {
          doc = JSON.parse(doc);
        } catch {
          throw new McpToolError('validation_failed', 'cassette is not valid JSON');
        }
      }
      const { body } = await api.put<CassetteView>(envPath(environmentId, '/cassette'), { body: { cassette: doc } });
      return { ...cassetteResult(environmentId, body), replaced: true };
    }
  );
}
