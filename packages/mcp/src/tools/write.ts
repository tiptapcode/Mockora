import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  createDefaultResponse,
  stripHiddenResponseFields,
  type EnvironmentDefinition,
  type FolderDefinition,
  type RouteDefinition,
  type RouteResponse,
  type RuntimeStatus
} from '@mockora/shared';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { MockoraClient } from '../client.js';
import { McpToolError } from '../errors.js';
import { containsRedacted, redactDefinition, type HeaderKV } from '@mockora/shared';
import { defineTool, environmentId, envPath, expectedVersion, id } from './common.js';
import { envSummary, findRoute, mockUrls, readEnv, routeSummary } from './model.js';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'WS'] as const;
const RESPONSE_MODES = ['static', 'script', 'forward-mutate', 'file', 'crud', 'sse'] as const;

/** Decision 9: header rows round-trip enabled and description (absent enabled = sent). */
const header = z.object({
  key: z.string(),
  value: z.string(),
  enabled: z.boolean().optional().describe('false = saved but not sent (default true)'),
  description: z.string().optional().describe('Editor note; never sent')
});

/** A response variant. Unknown fields pass through to the API's own validation. */
export const responseInput = z
  .looseObject({
    id: z.string().optional(),
    label: z.string().optional(),
    enabled: z.boolean().optional(),
    statusCode: z.number().int().min(100).max(599).optional(),
    headers: z.array(header).optional(),
    body: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional().describe('String, or JSON (stringified for you)'),
    latencyMs: z.number().int().min(0).optional(),
    isDefault: z.boolean().optional(),
    rules: z.array(z.record(z.string(), z.unknown())).optional().describe('Match rules: {target, modifier, operator, value, invert?}'),
    rulesOperator: z.enum(['AND', 'OR']).optional(),
    mode: z.enum(RESPONSE_MODES).optional(),
    script: z.record(z.string(), z.unknown()).optional().describe('{ source: "export default async function handler(event, context) { ... }" } for mode script'),
    forwardMutate: z.record(z.string(), z.unknown()).optional(),
    filePath: z.string().optional(),
    databucketId: z.string().optional(),
    scenario: z.record(z.string(), z.unknown()).optional().describe('{ name, requiredState?, newState? }'),
    sse: z.record(z.string(), z.unknown()).optional().describe('SSE events for mode sse')
  })
  .describe('Response variant');

type ResponseIn = z.infer<typeof responseInput>;

/** A7 / ED-2: script and forward-mutate keep no static status, headers or body. */
export function buildResponse(input: ResponseIn, base?: RouteResponse): RouteResponse {
  const body = input.body === undefined ? undefined : typeof input.body === 'string' ? input.body : JSON.stringify(input.body, null, 2);
  const merged = { ...(base ?? {}), ...input, ...(body === undefined ? {} : { body }) } as Partial<RouteResponse>;
  return stripHiddenResponseFields(createDefaultResponse({ ...merged, id: base?.id ?? input.id ?? randomUUID() }));
}

/** The marker redactDefinition writes (reads of secret headers show this). */
const REDACTED_MARKER = '[redacted]';
const isMarker = (v: unknown) => typeof v === 'string' && v === REDACTED_MARKER;
/** N2: "[REDACTED]", "[ redacted ]", " [redacted] " … look like the marker but are not it. */
export const isMarkerVariant = (v: unknown) =>
  typeof v === 'string' && v !== REDACTED_MARKER && v.replace(/\s+/g, '').toLowerCase() === REDACTED_MARKER;

/**
 * Decision 10: a header whose value is exactly the [redacted] marker keeps
 * the stored secret of the same key on the same response (the n-th row with
 * that key matches the n-th stored one). A marker on a key the stored list
 * does not have is refused: there is no secret to keep.
 */
export function restoreRedactedHeaders(next: unknown, stored: readonly HeaderKV[] | undefined, where: string): unknown {
  if (!Array.isArray(next)) return next;
  const seen = new Map<string, number>();
  return next.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const h = row as HeaderKV;
    const lower = String(h.key ?? '').toLowerCase();
    const nth = seen.get(lower) ?? 0;
    seen.set(lower, nth + 1);
    if (isMarkerVariant(h.value)) {
      // N2: storing it would overwrite the secret with that literal text
      throw new McpToolError(
        'redacted_literal_not_allowed',
        `${where}: header ${h.key} is "${String(h.value)}", a variant of the [redacted] placeholder. Send exactly [redacted] to keep the stored value, or send the real value.`,
        { header: h.key }
      );
    }
    if (!isMarker(h.value)) return row;
    const match = (stored ?? []).filter((x) => x.key.toLowerCase() === lower)[nth];
    if (!match) {
      throw new McpToolError(
        'validation_failed',
        `${where}: header ${h.key} is the [redacted] placeholder but no stored ${h.key} exists to keep. Send the real value.`,
        { header: h.key }
      );
    }
    return { ...h, value: match.value };
  });
}

/** Decision 10: restore markers in a response list against the stored route. */
function restoreResponses(list: unknown, stored: readonly RouteResponse[] | undefined, where: string): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((r) => {
    if (!r || typeof r !== 'object') return r;
    const resp = r as Partial<RouteResponse>;
    const base = resp.id ? stored?.find((x) => x.id === resp.id) : undefined;
    return resp.headers === undefined ? r : { ...resp, headers: restoreRedactedHeaders(resp.headers, base?.headers, `${where} response ${resp.label ?? resp.id ?? ''}`.trim()) };
  });
}

function refuseRedacted(value: unknown) {
  if (containsRedacted(value)) {
    throw new McpToolError(
      'validation_failed',
      'A value is the [redacted] placeholder from a read. Send the real value, or leave that field out to keep the stored one.'
    );
  }
}

function checkFolder(env: EnvironmentDefinition, folderId: string | null | undefined) {
  if (folderId && !env.folders.some((f) => f.id === folderId)) {
    throw new McpToolError('validation_failed', `Folder ${folderId} is not in environment ${env.id}`, { folderId });
  }
}

const routeFields = {
  method: z.enum(METHODS).optional(),
  path: z.string().min(1).optional().describe('Express path, e.g. /users/:id'),
  folderId: z.string().nullable().optional(),
  documentation: z.string().optional().describe('Label / notes shown in Studio'),
  enabled: z.boolean().optional(),
  type: z.enum(['http', 'ws', 'crud']).optional(),
  responseMode: z.enum(['rules', 'sequential', 'random']).optional(),
  sequenceEnd: z.enum(['loop', 'stick-on-last', '404']).optional(),
  randomSeed: z.string().optional()
};

type PutEnvResult = { environment: EnvironmentDefinition; status?: RuntimeStatus; runtime?: unknown };

export function registerWriteTools(server: McpServer, client: MockoraClient) {
  const apiUrl = client.config.apiUrl;

  defineTool(
    server,
    client,
    'create_environment',
    {
      title: 'Create environment',
      summary: 'Create an environment (name, port, base path).',
      scope: 'write',
      input: {
        name: z.string().min(1).max(120),
        port: z.number().int().min(1).max(65535).optional().describe('Listener port (next free one when omitted)'),
        endpointPrefix: z.string().optional().describe('Base path, e.g. /api/v1 (a missing leading slash or a trailing slash is normalized)'),
        workspaceId: z.string().optional().describe('Defaults to MOCKORA_WORKSPACE or the token workspace')
      }
    },
    async (args, { api, client }) => {
      const workspaceId = args.workspaceId ?? (await client.defaultWorkspace());
      const { body } = await api.post<EnvironmentDefinition>('/api/environments', {
        body: { name: args.name, port: args.port, endpointPrefix: args.endpointPrefix, workspaceId }
      });
      return { environment: envSummary(apiUrl, body, null) };
    }
  );

  defineTool(
    server,
    client,
    'update_environment',
    {
      title: 'Update environment',
      summary: 'Rename and change settings (port, base path, latency, CORS, headers). Not traffic mode or target: use set_traffic_mode / set_cassette_target.',
      scope: 'write',
      input: {
        environmentId,
        expectedVersion,
        name: z.string().min(1).max(120).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        hostname: z.string().optional(),
        endpointPrefix: z.string().optional(),
        latencyMs: z.number().int().min(0).optional(),
        cors: z.boolean().optional(),
        headers: z.array(header).optional().describe('Headers added to every response'),
        restoreRuntimeState: z.boolean().optional()
      }
    },
    async ({ environmentId, expectedVersion, ...patch }, { api }) => {
      if (patch.headers?.some((h) => isMarker(h.value) || isMarkerVariant(h.value))) {
        const { environment } = await readEnv(api, environmentId);
        patch.headers = restoreRedactedHeaders(patch.headers, environment.headers, 'Environment') as typeof patch.headers;
      }
      refuseRedacted(patch);
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (!Object.keys(clean).length) throw new McpToolError('validation_failed', 'Nothing to update');
      const { body } = await api.put<PutEnvResult>(envPath(environmentId), { body: clean, ifMatch: expectedVersion });
      return { ...envSummary(apiUrl, body.environment, body.status), runtime: body.runtime ?? null };
    }
  );

  defineTool(
    server,
    client,
    'create_route',
    {
      title: 'Create route',
      summary: 'Add a route: method, path, folder, and responses (static, script, forward-mutate, file, crud, sse) with rules and latency. Script and forward-mutate responses drop static status/headers/body (A7).',
      scope: 'write',
      input: {
        environmentId,
        expectedVersion,
        ...routeFields,
        method: z.enum(METHODS),
        path: z.string().min(1).describe('Express path, e.g. /users/:id'),
        responses: z.array(responseInput).optional().describe('Defaults to one 200 JSON response')
      }
    },
    async ({ environmentId, expectedVersion, responses, ...route }, { api }) => {
      refuseRedacted({ route, responses });
      const { environment } = await readEnv(api, environmentId);
      checkFolder(environment, route.folderId);
      const built = (responses?.length ? responses : [{}]).map((r) => buildResponse(r));
      if (!built.some((r) => r.isDefault)) built[0]!.isDefault = true;
      const routeId = randomUUID();
      const { body } = await api.post<EnvironmentDefinition>(envPath(environmentId, '/routes'), {
        body: { ...route, id: routeId, responses: built },
        ifMatch: expectedVersion
      });
      const created = body.routes.find((r) => r.id === routeId) ?? body.routes[body.routes.length - 1]!;
      return { version: body.version, ...routeSummary(body, created), route: redactDefinition(created) };
    }
  );

  defineTool(
    server,
    client,
    'update_route',
    {
      title: 'Update route',
      summary: 'Change a route\'s method, path, folder, label, mode or full response list.',
      scope: 'write',
      input: {
        environmentId,
        routeId: id('Route'),
        expectedVersion,
        ...routeFields,
        responses: z.array(responseInput).optional().describe('Replaces the whole list; omit to keep it')
      }
    },
    async ({ environmentId, routeId, expectedVersion, responses: input, ...patch }, { api }) => {
      const { environment } = await readEnv(api, environmentId);
      const current = findRoute(environment, routeId);
      const responses = restoreResponses(input, current.responses, `Route ${current.method} ${current.path}`) as typeof input;
      refuseRedacted({ patch, responses });
      checkFolder(environment, patch.folderId);
      const body: Partial<RouteDefinition> = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (responses) {
        body.responses = responses.map((r) => buildResponse(r, current.responses.find((x) => x.id === r.id)));
      }
      if (!Object.keys(body).length) throw new McpToolError('validation_failed', 'Nothing to update');
      const { body: env } = await api.put<EnvironmentDefinition>(envPath(environmentId, `/routes/${encodeURIComponent(routeId)}`), {
        body,
        ifMatch: expectedVersion
      });
      const route = findRoute(env, routeId);
      return { version: env.version, ...routeSummary(env, route), route: redactDefinition(route) };
    }
  );

  async function putResponses(
    apiArgs: { environmentId: string; routeId: string; expectedVersion: number },
    api: Parameters<Parameters<typeof defineTool>[4]>[1]['api'],
    change: (route: RouteDefinition) => RouteResponse[]
  ) {
    const { environment } = await readEnv(api, apiArgs.environmentId);
    const route = findRoute(environment, apiArgs.routeId);
    const responses = change(route);
    const { body: env } = await api.put<EnvironmentDefinition>(
      envPath(apiArgs.environmentId, `/routes/${encodeURIComponent(apiArgs.routeId)}`),
      { body: { responses }, ifMatch: apiArgs.expectedVersion }
    );
    const updated = findRoute(env, apiArgs.routeId);
    return { version: env.version, ...routeSummary(env, updated), responses: redactDefinition(updated.responses) };
  }

  defineTool(
    server,
    client,
    'add_response',
    {
      title: 'Add response',
      summary: 'Add a response variant with its rules to a route; optionally make it the default.',
      scope: 'write',
      input: { environmentId, routeId: id('Route'), expectedVersion, response: responseInput, makeDefault: z.boolean().optional() }
    },
    async ({ environmentId, routeId, expectedVersion, response, makeDefault }, { api }) => {
      refuseRedacted(response);
      return putResponses({ environmentId, routeId, expectedVersion }, api, (route) => {
        const added = buildResponse({ ...response, isDefault: makeDefault ?? false });
        const list = [...route.responses, added];
        return makeDefault ? list.map((r) => ({ ...r, isDefault: r.id === added.id })) : list;
      });
    }
  );

  defineTool(
    server,
    client,
    'update_response',
    {
      title: 'Update response',
      summary: 'Edit one response variant and its rules, or set it as the default.',
      scope: 'write',
      input: {
        environmentId,
        routeId: id('Route'),
        responseId: id('Response'),
        expectedVersion,
        patch: responseInput.optional(),
        makeDefault: z.boolean().optional()
      }
    },
    async ({ environmentId, routeId, responseId, expectedVersion, patch, makeDefault }, { api }) => {
      return putResponses({ environmentId, routeId, expectedVersion }, api, (route) => {
        const current = route.responses.find((r) => r.id === responseId);
        if (!current) throw new McpToolError('not_found', `Response ${responseId} is not on route ${routeId}`);
        const restored = patch?.headers ? { ...patch, headers: restoreRedactedHeaders(patch.headers, current.headers, `Response ${current.label}`) as typeof patch.headers } : patch;
        refuseRedacted(restored);
        return route.responses.map((r) => {
          const next = r.id === responseId ? buildResponse({ ...(restored ?? {}), id: r.id }, r) : r;
          return makeDefault ? { ...next, isDefault: r.id === responseId } : next;
        });
      });
    }
  );

  async function putFolders(
    api: Parameters<Parameters<typeof defineTool>[4]>[1]['api'],
    environmentId: string,
    expectedVersion: number,
    change: (folders: FolderDefinition[]) => FolderDefinition[]
  ) {
    const { environment } = await readEnv(api, environmentId);
    const folders = change(environment.folders.map((f) => ({ ...f }))).map((f, i) => ({ ...f, sortOrder: i }));
    const { body } = await api.put<PutEnvResult>(envPath(environmentId), { body: { folders }, ifMatch: expectedVersion });
    return {
      environmentId,
      version: body.environment.version,
      folders: body.environment.folders.map((f) => ({ id: f.id, name: f.name }))
    };
  }

  defineTool(
    server,
    client,
    'create_folder',
    {
      title: 'Create folder',
      summary: 'Add a folder to an environment.',
      scope: 'write',
      input: { environmentId, expectedVersion, name: z.string().min(1).max(120) }
    },
    async ({ environmentId, expectedVersion, name }, { api }) =>
      putFolders(api, environmentId, expectedVersion, (folders) => [...folders, { id: randomUUID(), name, sortOrder: folders.length }])
  );

  defineTool(
    server,
    client,
    'rename_folder',
    {
      title: 'Rename folder',
      summary: 'Rename a folder in an environment.',
      scope: 'write',
      input: { environmentId, expectedVersion, folderId: id('Folder'), name: z.string().min(1).max(120) }
    },
    async ({ environmentId, expectedVersion, folderId, name }, { api }) =>
      putFolders(api, environmentId, expectedVersion, (folders) => {
        if (!folders.some((f) => f.id === folderId)) throw new McpToolError('not_found', `Folder ${folderId} is not in environment ${environmentId}`);
        return folders.map((f) => (f.id === folderId ? { ...f, name } : f));
      })
  );

  defineTool(
    server,
    client,
    'reorder_folders',
    {
      title: 'Reorder folders',
      summary: 'Set the folder order within one environment (every folder id of that environment, once).',
      scope: 'write',
      input: { environmentId, expectedVersion, folderIds: z.array(z.string()).min(1) }
    },
    async ({ environmentId, expectedVersion, folderIds }, { api }) =>
      putFolders(api, environmentId, expectedVersion, (folders) => {
        const have = new Set(folders.map((f) => f.id));
        const given = new Set(folderIds);
        // M-T20: folders from another environment (or a partial list) are rejected
        const foreign = folderIds.filter((f) => !have.has(f));
        if (foreign.length || given.size !== folderIds.length || given.size !== have.size) {
          throw new McpToolError('validation_failed', 'folderIds must list every folder of this environment exactly once', {
            unknown: foreign,
            expected: [...have]
          });
        }
        return folderIds.map((fid) => folders.find((f) => f.id === fid)!);
      })
  );

  async function startMock(api: Parameters<Parameters<typeof defineTool>[4]>[1]['api'], environmentId: string) {
    const { body: status } = await api.post<RuntimeStatus>(envPath(environmentId, '/start'));
    const { environment } = await readEnv(api, environmentId);
    return { environmentId, running: status.running, port: status.port, ...mockUrls(apiUrl, environment, status), sessionEpoch: status.sessionEpoch ?? null };
  }

  defineTool(
    server,
    client,
    'start_mock',
    { title: 'Start mock', summary: 'Start the mock listener; returns the mock URL.', scope: 'write', idempotent: true, input: { environmentId } },
    async ({ environmentId }, { api }) => startMock(api, environmentId)
  );

  defineTool(
    server,
    client,
    'stop_mock',
    { title: 'Stop mock', summary: 'Stop the mock listener.', scope: 'write', idempotent: true, input: { environmentId } },
    async ({ environmentId }, { api }) => {
      const { body } = await api.post<{ stopped: boolean }>(envPath(environmentId, '/stop'));
      return { environmentId, stopped: body.stopped, running: false };
    }
  );

  defineTool(
    server,
    client,
    'restart_mock',
    { title: 'Restart mock', summary: 'Stop then start the mock; returns the mock URL.', scope: 'write', input: { environmentId } },
    async ({ environmentId }, { api }) => {
      await api.post(envPath(environmentId, '/stop'));
      return startMock(api, environmentId);
    }
  );

  defineTool(
    server,
    client,
    'reset_replay_session',
    {
      title: 'Reset replay session',
      summary: 'SS-2 reset: replay state back to INITIAL, used occurrences and the idempotency cache cleared, new session epoch.',
      scope: 'write',
      input: { environmentId }
    },
    async ({ environmentId }, { api }) => {
      const { body } = await api.post<{ ok: boolean; session: { epoch: string } | null }>(envPath(environmentId, '/cassette/reset-session'));
      return { environmentId, ...body };
    }
  );

  defineTool(
    server,
    client,
    'import_environment',
    {
      title: 'Import environment',
      summary: 'Import environment JSON (e.g. from export_environment) as a NEW environment with new ids. Never overwrites an existing one. Traffic mode starts as mock.',
      scope: 'write',
      input: {
        document: z.union([z.string(), z.record(z.string(), z.unknown())]).describe('Environment JSON (object or string)'),
        name: z.string().min(1).max(120).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        workspaceId: z.string().optional()
      }
    },
    async ({ document, name, port, workspaceId }, { api, client }) => {
      const doc = parseImport(await restoreFromSource(api, document));
      refuseRedacted(doc);
      const ws = workspaceId ?? (await client.defaultWorkspace());
      const { body } = await api.post<EnvironmentDefinition>('/api/environments', {
        body: { ...doc, ...(name ? { name } : {}), ...(port ? { port } : {}), workspaceId: ws }
      });
      return { environment: envSummary(apiUrl, body, null), importedRoutes: body.routes.length, importedFolders: body.folders.length };
    }
  );
}

/**
 * Decision 10: an export_environment document read back in. Header markers
 * keep the secret stored on the environment it came from (same route,
 * response and key), when this token can read that environment.
 */
async function restoreFromSource(api: { get: <T>(path: string) => Promise<{ body: T }> }, document: unknown): Promise<unknown> {
  let raw: unknown = document;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return document; // parseImport reports it
    }
  }
  if (!containsRedacted(raw) || !raw || typeof raw !== 'object') return raw;
  const wrapped = 'environment' in (raw as object);
  const src = (wrapped ? (raw as { environment: unknown }).environment : raw) as Record<string, unknown>;
  if (typeof src?.id !== 'string') return raw;
  let source: EnvironmentDefinition | null = null;
  try {
    source = (await api.get<EnvironmentDefinition>(envPath(src.id, '/export/json'))).body;
  } catch {
    source = null; // not readable: markers stay and are refused below
  }
  if (!source) return raw;
  const restored: Record<string, unknown> = {
    ...src,
    headers: restoreRedactedHeaders(src.headers, source.headers, 'Environment'),
    routes: Array.isArray(src.routes)
      ? src.routes.map((r) => {
          const route = r as Partial<RouteDefinition>;
          const base = source!.routes.find((x) => x.id === route.id);
          return { ...route, responses: restoreResponses(route.responses, base?.responses, `Route ${route.method ?? ''} ${route.path ?? ''}`.trim()) };
        })
      : src.routes
  };
  return wrapped ? { ...(raw as object), environment: restored } : restored;
}

/** Validate an import and give every object a new id (folder links remapped). */
export function parseImport(document: unknown): Partial<EnvironmentDefinition> {
  let raw: unknown = document;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new McpToolError('validation_failed', 'document is not valid JSON');
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpToolError('validation_failed', 'document must be an environment object');
  }
  const src = ('environment' in (raw as object) ? (raw as { environment: unknown }).environment : raw) as Record<string, unknown>;
  if (typeof src.name !== 'string' && !Array.isArray(src.routes)) {
    throw new McpToolError('validation_failed', 'document needs at least a name or a routes array');
  }
  if (src.routes !== undefined && !Array.isArray(src.routes)) throw new McpToolError('validation_failed', 'routes must be an array');
  if (src.folders !== undefined && !Array.isArray(src.folders)) throw new McpToolError('validation_failed', 'folders must be an array');
  const folderMap = new Map<string, string>();
  const folders = ((src.folders as FolderDefinition[] | undefined) ?? []).map((f, i) => {
    const nid = randomUUID();
    if (f && typeof f.id === 'string') folderMap.set(f.id, nid);
    return { id: nid, name: String(f?.name ?? `Folder ${i + 1}`), sortOrder: i };
  });
  const routes = ((src.routes as RouteDefinition[] | undefined) ?? []).map((r) => {
    if (!r || typeof r !== 'object') throw new McpToolError('validation_failed', 'every route must be an object');
    return {
      ...r,
      id: randomUUID(),
      folderId: r.folderId ? folderMap.get(r.folderId) ?? null : null,
      responses: (Array.isArray(r.responses) ? r.responses : []).map((x) =>
        stripHiddenResponseFields(createDefaultResponse({ ...x, id: randomUUID() }))
      )
    };
  });
  const { id: _id, version: _v, createdAt: _c, updatedAt: _u, workspaceId: _w, sortOrder: _s, ...rest } = src;
  return {
    ...(rest as Partial<EnvironmentDefinition>),
    folders,
    routes,
    // imports never change traffic: that needs the traffic scope (set_traffic_mode)
    trafficMode: 'mock',
    cassetteTargetBaseUrl: ''
  };
}
