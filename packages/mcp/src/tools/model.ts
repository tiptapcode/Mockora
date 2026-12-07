import type { EnvironmentDefinition, RouteDefinition, RuntimeStatus } from '@mockora/shared';
import { McpToolError } from '../errors.js';
import { envPath, type Api } from './common.js';

export type EnvResponse = { environment: EnvironmentDefinition; status?: RuntimeStatus };

export async function readEnv(api: Api, environmentId: string): Promise<EnvResponse> {
  return (await api.get<EnvResponse>(envPath(environmentId))).body;
}

export function findRoute(env: EnvironmentDefinition, routeId: string): RouteDefinition {
  const route = env.routes.find((r) => r.id === routeId);
  if (!route) throw new McpToolError('not_found', `Route ${routeId} is not in environment ${env.id}`, { routeId });
  return route;
}

/** Where a running mock answers: its own listener and the stable /m gateway. */
export function mockUrls(apiUrl: string, env: Pick<EnvironmentDefinition, 'id' | 'endpointPrefix'>, status?: RuntimeStatus | null) {
  const prefix = env.endpointPrefix ? `/${env.endpointPrefix.replace(/^\/+|\/+$/g, '')}` : '';
  return {
    url: status?.running && status.baseUrl ? status.baseUrl : null,
    gatewayUrl: `${apiUrl}/m/${env.id}${prefix}`
  };
}

export function envSummary(apiUrl: string, env: EnvironmentDefinition, status?: RuntimeStatus | null) {
  return {
    id: env.id,
    name: env.name,
    workspaceId: env.workspaceId ?? null,
    port: env.port,
    ...mockUrls(apiUrl, env, status),
    running: Boolean(status?.running),
    trafficMode: env.trafficMode ?? 'mock',
    version: env.version,
    routeCount: env.routes?.length ?? 0,
    folderCount: env.folders?.length ?? 0
  };
}

export function routeSummary(env: EnvironmentDefinition, r: RouteDefinition) {
  const folder = r.folderId ? env.folders.find((f) => f.id === r.folderId) : undefined;
  const defaultResponse = r.responses.find((x) => x.isDefault) ?? r.responses[0];
  return {
    id: r.id,
    method: r.method,
    path: r.path,
    type: r.type,
    enabled: r.enabled,
    label: r.documentation || defaultResponse?.label || '',
    /** Response selection: rules (default), sequential or random. */
    responseMode: r.responseMode ?? 'rules',
    /** Mode of the default response: static, script, forward-mutate, file, crud, sse... */
    mode: defaultResponse?.mode ?? 'static',
    folderId: r.folderId ?? null,
    folderName: folder?.name ?? null,
    responseCount: r.responses.length
  };
}
