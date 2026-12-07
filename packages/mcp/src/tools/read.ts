import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CassetteDocument, EnvironmentDefinition, RequestLogEntry, RuntimeStatus } from '@mockora/shared';
import { z } from 'zod';
import type { MockoraClient } from '../client.js';
import { MAX_ROWS, preview, redactDefinition, redactHeaders, redactPath, redactQuery, redactUrl } from '@mockora/shared';
import { untrusted } from '../untrusted.js';
import { MCP_VERSION } from '../version.js';
import { defineTool, environmentId, envPath, id, nextCursor, page } from './common.js';
import { envSummary, findRoute, readEnv, routeSummary } from './model.js';

type EnvList = { environments: EnvironmentDefinition[]; statuses: RuntimeStatus[] | Record<string, RuntimeStatus> };
type CassetteView = {
  cassette: CassetteDocument;
  stats: { entries: number; bytes: number };
  limits: Record<string, number>;
  trafficMode: string;
  cassetteMatchMode: string;
  cassetteTargetBaseUrl: string;
  session: { epoch: string; state?: string; usedOccurrences?: number; usedSequences?: number[] } | null;
};

function statusFor(statuses: EnvList['statuses'], envId: string): RuntimeStatus | undefined {
  if (Array.isArray(statuses)) return statuses.find((s) => s.environmentId === envId);
  return statuses?.[envId];
}

/** How a logged request was handled (route, cassette hit/miss, proxy, unhandled). */
function matchedBy(e: RequestLogEntry): string {
  if (e.mode === 'replay') {
    // A3: a miss carries X-Mockora-Cassette: miss (a recorded 404 is a hit)
    // M7: header names compared case-insensitively
    const flag = Object.entries(e.responseHeaders ?? {}).find(([k]) => k.toLowerCase() === 'x-mockora-cassette')?.[1];
    return String(Array.isArray(flag) ? flag[0] : flag).toLowerCase() === 'miss' ? 'cassette_miss' : 'cassette_hit';
  }
  if (e.mode === 'record') return 'cassette_record';
  if (e.mode === 'proxy') return 'proxy';
  if (e.mode === 'unhandled' || (!e.matchedRouteId && !e.mode)) return 'unhandled';
  return 'route';
}

export function registerReadTools(server: McpServer, client: MockoraClient) {
  const apiUrl = client.config.apiUrl;

  defineTool(
    server,
    client,
    'get_status',
    {
      title: 'Mockora status',
      summary: 'API mode (desktop or server) and version, and this token\'s scopes and workspace.',
      scope: 'read',
      readOnly: true,
      input: {}
    },
    async (_args, { client }) => {
      const health = await client.ensureCompatible();
      const auth = await client.authStatus();
      return {
        apiUrl,
        mode: health.runtime ?? 'server',
        apiVersion: health.apiVersion,
        mcpVersion: MCP_VERSION,
        health: health.status ?? 'ok',
        authRequired: auth.authRequired,
        role: auth.role ?? auth.effectiveRole,
        tokenSource: client.config.tokenSource,
        token: auth.token
          ? {
              name: auth.token.name,
              kind: auth.token.kind,
              scopes: auth.token.scopes,
              workspaceId: auth.token.workspaceId,
              expiresAt: auth.token.expiresAt
            }
          : null,
        defaultWorkspace: client.config.workspace ?? auth.token?.workspaceId ?? null
      };
    }
  );

  defineTool(
    server,
    client,
    'list_environments',
    {
      title: 'List environments',
      summary: 'Environments with id, name, port and mock URL, running state, traffic mode and version.',
      scope: 'read',
      readOnly: true,
      input: { workspaceId: z.string().optional().describe('Defaults to MOCKORA_WORKSPACE or the token workspace') }
    },
    async ({ workspaceId }, { api, client }) => {
      const ws = workspaceId ?? (await client.defaultWorkspace());
      const { body } = await api.get<EnvList>('/api/environments', { query: { workspaceId: ws } });
      return {
        workspaceId: ws ?? null,
        environments: body.environments.map((e) => envSummary(apiUrl, e, statusFor(body.statuses, e.id)))
      };
    }
  );

  defineTool(
    server,
    client,
    'get_environment',
    {
      title: 'Get environment',
      summary: 'Full definition: routes, folders, settings and version. Sensitive header values show as [redacted].',
      scope: 'read',
      readOnly: true,
      input: { environmentId }
    },
    async ({ environmentId }, { api }) => {
      const { environment, status } = await readEnv(api, environmentId);
      return {
        ...envSummary(apiUrl, environment, status),
        environment: redactDefinition(environment)
      };
    }
  );

  defineTool(
    server,
    client,
    'list_routes',
    {
      title: 'List routes',
      summary: 'Routes in an environment (method, path, mode, label), optionally one folder.',
      scope: 'read',
      readOnly: true,
      input: {
        environmentId,
        folderId: z.string().nullable().optional().describe('Only this folder; null for ungrouped routes')
      }
    },
    async ({ environmentId, folderId }, { api }) => {
      const { environment } = await readEnv(api, environmentId);
      const routes = environment.routes.filter((r) =>
        folderId === undefined ? true : folderId === null ? !r.folderId : r.folderId === folderId
      );
      return {
        environmentId,
        version: environment.version,
        folders: environment.folders.map((f) => ({ id: f.id, name: f.name })),
        routes: routes.map((r) => routeSummary(environment, r))
      };
    }
  );

  defineTool(
    server,
    client,
    'get_route',
    {
      title: 'Get route',
      summary: 'One route with its responses and rules.',
      scope: 'read',
      readOnly: true,
      input: { environmentId, routeId: id('Route') }
    },
    async ({ environmentId, routeId }, { api }) => {
      const { environment } = await readEnv(api, environmentId);
      const route = findRoute(environment, routeId);
      return { environmentId, version: environment.version, ...routeSummary(environment, route), route: redactDefinition(route) };
    }
  );

  defineTool(
    server,
    client,
    'get_logs',
    {
      title: 'Request logs',
      summary: 'Recent requests to a mock (method, path, status, matched route or cassette hit/miss, latency), newest first. Bodies are redacted 2 KB previews inside untrustedContent.',
      scope: 'read',
      readOnly: true,
      input: {
        environmentId,
        limit: z.number().int().min(1).max(MAX_ROWS).optional().describe(`Rows per page (max ${MAX_ROWS})`),
        cursor: z.string().optional().describe('nextCursor from the previous page'),
        method: z.string().optional(),
        statusCode: z.number().int().optional(),
        pathContains: z.string().optional(),
        matched: z.enum(['route', 'cassette_hit', 'cassette_miss', 'cassette_record', 'proxy', 'unhandled']).optional(),
        includeBodies: z.boolean().optional().describe('Include redacted body previews (default true)')
      }
    },
    async (args, { api }) => {
      const { body } = await api.get<{ logs: RequestLogEntry[] }>(envPath(args.environmentId, '/logs'));
      const all = [...(body.logs ?? [])]
        .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
        .filter((e) => !args.method || e.method.toUpperCase() === args.method.toUpperCase())
        .filter((e) => args.statusCode === undefined || e.statusCode === args.statusCode)
        .filter((e) => !args.pathContains || e.path.includes(args.pathContains))
        .filter((e) => !args.matched || matchedBy(e) === args.matched);
      const [offset, size] = page(args.cursor, args.limit, MAX_ROWS);
      const rows = all.slice(offset, offset + size).map((e) => ({
        id: e.id,
        timestamp: e.timestamp,
        method: e.method,
        path: redactPath(e.path),
        status: e.statusCode,
        durationMs: e.durationMs,
        matched: matchedBy(e),
        matchedRouteId: e.matchedRouteId ?? null,
        mode: e.mode ?? null,
        ...(e.fault ? { fault: e.fault } : {}),
        ...(e.error ? { error: e.error } : {}),
        ...(args.includeBodies === false
          ? {}
          : {
              request: {
                headers: redactHeaders(e.requestHeaders),
                query: redactQuery(e.requestQuery),
                body: preview(e.requestBody)
              },
              response: { headers: redactHeaders(e.responseHeaders), body: preview(e.responseBody) },
              ...(e.upstream
                ? { upstream: { statusCode: e.upstream.statusCode, body: preview(e.upstream.body), error: e.upstream.error } }
                : {})
            })
      }));
      return {
        environmentId: args.environmentId,
        total: all.length,
        returned: rows.length,
        nextCursor: nextCursor(offset, size, all.length),
        ...untrusted(rows)
      };
    }
  );

  defineTool(
    server,
    client,
    'get_cassette_summary',
    {
      title: 'Cassette summary',
      summary: 'Cassette entry count and size, matching mode, replay session epoch and state, used occurrences. No bodies.',
      scope: 'read',
      readOnly: true,
      input: { environmentId }
    },
    async ({ environmentId }, { api }) => {
      const { body } = await api.get<CassetteView>(envPath(environmentId, '/cassette'));
      return {
        environmentId,
        trafficMode: body.trafficMode,
        cassetteMatchMode: body.cassetteMatchMode,
        cassetteTargetBaseUrl: redactUrl(body.cassetteTargetBaseUrl),
        entries: body.stats.entries,
        bytes: body.stats.bytes,
        limits: body.limits,
        session: body.session
          ? {
              epoch: body.session.epoch,
              state: body.session.state ?? null,
              usedOccurrences: body.session.usedOccurrences ?? null
            }
          : null,
        running: Boolean(body.session)
      };
    }
  );

  defineTool(
    server,
    client,
    'list_cassette_interactions',
    {
      title: 'Cassette interactions',
      summary: 'Recorded entries: sequence, method, path, status, body hash. Headers redacted; bodies only as redacted 2 KB previews when asked. Inside untrustedContent.',
      scope: 'read',
      readOnly: true,
      input: {
        environmentId,
        limit: z.number().int().min(1).max(MAX_ROWS).optional(),
        cursor: z.string().optional(),
        includePreviews: z.boolean().optional().describe('Add redacted, truncated body previews (default false)')
      }
    },
    async ({ environmentId, limit, cursor, includePreviews }, { api }) => {
      const { body } = await api.get<CassetteView>(envPath(environmentId, '/cassette'));
      const all = [...(body.cassette?.interactions ?? [])].sort((a, b) => a.sequence - b.sequence);
      const used = new Set(body.session?.usedSequences ?? []);
      const [offset, size] = page(cursor, limit, MAX_ROWS);
      const rows = all.slice(offset, offset + size).map((i) => ({
        id: i.id,
        sequence: i.sequence,
        recordedAt: i.recordedAt,
        method: i.request.method,
        path: redactPath(i.request.path),
        status: i.response.status,
        bodyHash: i.request.body_hash,
        stateRequired: i.state_required,
        stateNext: i.state_next,
        used: used.has(i.sequence),
        requestHeaders: redactHeaders(i.request.headers),
        responseHeaders: redactHeaders(i.response.headers),
        ...(includePreviews
          ? { responseBody: preview(i.response.body, { encoding: i.response.bodyEncoding }) }
          : {})
      }));
      return {
        environmentId,
        total: all.length,
        returned: rows.length,
        nextCursor: nextCursor(offset, size, all.length),
        ...untrusted(rows)
      };
    }
  );

  defineTool(
    server,
    client,
    'export_environment',
    {
      title: 'Export environment',
      summary: 'Environment JSON for import elsewhere, with secrets (sensitive headers, credentials) stripped.',
      scope: 'read',
      readOnly: true,
      input: { environmentId }
    },
    async ({ environmentId }, { api }) => {
      const { body } = await api.get<EnvironmentDefinition>(envPath(environmentId, '/export/json'));
      return { environmentId, environment: redactDefinition(body) };
    }
  );
}
