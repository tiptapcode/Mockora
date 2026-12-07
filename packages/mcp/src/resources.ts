import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EnvironmentDefinition } from '@mockora/shared';
import type { MockoraClient } from './client.js';
import { redactDefinition } from '@mockora/shared';

/** §5: read-only resources. */
export function registerResources(server: McpServer, client: MockoraClient) {
  const api = client.forTool('resource');
  const list = async () => {
    await client.ensureCompatible();
    const ws = await client.defaultWorkspace();
    const { body } = await api.get<{ environments: EnvironmentDefinition[] }>('/api/environments', { query: { workspaceId: ws } });
    return body.environments;
  };
  const envId = (v: string | string[] | undefined) => encodeURIComponent(String(Array.isArray(v) ? v[0] : v ?? ''));

  server.registerResource(
    'environment',
    new ResourceTemplate('mockora://environments/{id}', {
      list: async () => ({
        resources: (await list()).map((e) => ({
          uri: `mockora://environments/${e.id}`,
          name: e.name,
          mimeType: 'application/json',
          description: `Mockora environment ${e.name} (definition)`
        }))
      })
    }),
    { title: 'Mockora environment', description: 'Environment definition (routes, folders, settings, version); sensitive headers redacted.', mimeType: 'application/json' },
    async (uri, vars) => {
      await client.ensureCompatible();
      const { body } = await api.get<{ environment: EnvironmentDefinition }>(`/api/environments/${envId(vars.id)}`);
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(redactDefinition(body.environment), null, 2) }] };
    }
  );

  server.registerResource(
    'environment-openapi',
    new ResourceTemplate('mockora://environments/{id}/openapi', {
      list: async () => ({
        resources: (await list()).map((e) => ({
          uri: `mockora://environments/${e.id}/openapi`,
          name: `${e.name} (OpenAPI)`,
          mimeType: 'application/yaml'
        }))
      })
    }),
    { title: 'Mockora environment as OpenAPI', description: 'OpenAPI 3 view generated from the environment routes.', mimeType: 'application/yaml' },
    async (uri, vars) => {
      await client.ensureCompatible();
      const { body } = await api.get<string>(`/api/environments/${envId(vars.id)}/export/openapi`, { text: true });
      return { contents: [{ uri: uri.href, mimeType: 'application/yaml', text: String(body) }] };
    }
  );
}
