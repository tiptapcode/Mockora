import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { MockoraClient } from '../client.js';
import { McpToolError, toToolError } from '../errors.js';

/** M3: the scope a tool needs (documentation and README; the API enforces it). */
export type ToolScope = 'read' | 'write' | 'traffic' | 'destructive';

export type ToolInfo = { name: string; scope: ToolScope; summary: string; confirm: boolean };

/** Every registered tool, in registration order (README / traceability / tests). */
export const TOOL_CATALOG: ToolInfo[] = [];

export type Api = ReturnType<MockoraClient['forTool']>;

export type ToolContext = { api: Api; client: MockoraClient };

type Shape = z.ZodRawShape;

/** M6: per server, each tool's strict schema and handler (our tools/call path). */
type Strict = { schema: z.ZodType; run: (args: unknown) => Promise<CallToolResult> };
const STRICT = new WeakMap<McpServer, Map<string, Strict>>();

/** M6: zod issues as the §7 `validation_failed` details (no values echoed). */
function argError(tool: string, error: z.ZodError): McpToolError {
  const issues = error.issues.map((i) => ({
    path: i.path.map(String).join('.') || '(arguments)',
    code: i.code,
    message: i.message,
    ...(i.code === 'unrecognized_keys' ? { keys: (i as { keys?: string[] }).keys } : {})
  }));
  const first = issues[0];
  return new McpToolError(
    'validation_failed',
    `Invalid arguments for ${tool}: ${first ? `${first.path}: ${first.message}` : 'see details'}`,
    { tool, issues }
  );
}

/**
 * M6: replace the SDK's tools/call handler so bad arguments (wrong types,
 * `confirm: "true"`, unknown keys) come back in the §7 error shape instead of
 * the SDK's plain-text message. Call once after every tool is registered.
 */
export function installStrictToolCalls(server: McpServer) {
  const tools = STRICT.get(server) ?? new Map<string, Strict>();
  server.server.removeRequestHandler('tools/call');
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.get(request.params.name);
    if (!tool) {
      return fail(new McpToolError('not_found', `No Mockora tool named ${request.params.name}`, { tool: request.params.name }));
    }
    return tool.run(request.params.arguments ?? {});
  });
}

export const id = (what: string) => z.string().min(1).describe(`${what} id`);
export const environmentId = id('Environment');
export const expectedVersion = z
  .number()
  .int()
  .positive()
  .describe('The environment version you last read (get_environment / list_environments). Sent as If-Match; a stale value fails with version_conflict.');
export const confirm = z
  .boolean()
  .optional()
  .describe('Must be true. Ask the user first: this tool deletes or resets data.');

export function ok(result: unknown): CallToolResult {
  const structured = result && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>) : { result };
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: structured };
}

export function fail(err: unknown): CallToolResult {
  const e = toToolError(err).toJSON();
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(e, null, 2) }], structuredContent: e };
}

/**
 * Register one tool. Order of checks: S-2 `confirm: true` for destructive
 * tools (400 confirm_required, nothing sent), then the §3 API version check,
 * then the handler. Errors always come back in the §7 shape.
 */
/** The `api` a local tool gets: any use is a bug, never a request. */
const NO_API = new Proxy({} as ReturnType<MockoraClient['forTool']>, {
  get() {
    throw new McpToolError('api_error', 'a local tool tried to call the Mockora API');
  }
});

export function defineTool<S extends Shape>(
  server: McpServer,
  client: MockoraClient,
  name: string,
  def: {
    title: string;
    summary: string;
    description?: string;
    scope: ToolScope;
    input: S;
    readOnly?: boolean;
    idempotent?: boolean;
    /**
     * Answered by the MCP server itself: no API call (not even the version
     * check), no token scope needed. The handler's `api` is unusable.
     */
    local?: boolean;
  },
  handler: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<unknown>
) {
  const destructive = def.scope === 'destructive';
  TOOL_CATALOG.push({ name, scope: def.scope, summary: def.summary, confirm: destructive });
  // M6: unknown arguments are an error, not silently dropped
  const schema = z.object(def.input).strict();
  server.registerTool(
    name,
    {
      title: def.title,
      description: `${def.summary}${def.description ? `\n\n${def.description}` : ''}\n\n${
        def.local
          ? 'Makes no API call and needs no token scope.'
          : `Needs the \`${def.scope}\` token scope${
              destructive ? ' and confirm: true (ask the user first)' : def.scope === 'traffic' ? ' (confirm with the user first)' : ''
            }.`
      }`,
      inputSchema: schema,
      annotations: {
        title: def.title,
        readOnlyHint: def.readOnly ?? false,
        destructiveHint: destructive,
        idempotentHint: def.idempotent ?? def.readOnly ?? false,
        openWorldHint: false
      }
    },
    (async () => fail(new McpToolError('api_error', 'tools/call is served by installStrictToolCalls'))) as never
  );
  const run = async (raw: unknown): Promise<CallToolResult> => {
    try {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw argError(name, parsed.error);
      const args = parsed.data as z.infer<z.ZodObject<S>>;
      if (destructive && (args as { confirm?: unknown }).confirm !== true) {
        throw new McpToolError(
          'confirm_required',
          `${name} deletes or resets data. Ask the user, then call it again with confirm: true.`,
          { status: 400, tool: name }
        );
      }
      if (def.local) return ok(await handler(args, { api: NO_API, client }));
      await client.ensureCompatible();
      return ok(await handler(args, { api: client.forTool(name), client }));
    } catch (err) {
      return fail(err);
    }
  };
  const tools = STRICT.get(server) ?? new Map<string, Strict>();
  tools.set(name, { schema, run });
  STRICT.set(server, tools);
}

/** Build a path with encoded ids. */
export function envPath(environmentId: string, rest = '') {
  return `/api/environments/${encodeURIComponent(environmentId)}${rest}`;
}

/** `cursor` is an opaque offset string; returns [offset, limit]. */
export function page(cursor: string | undefined, limit: number | undefined, max: number, dflt = 50): [number, number] {
  const offset = cursor ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0;
  const size = Math.min(Math.max(limit ?? dflt, 1), max);
  return [offset, size];
}

export function nextCursor(offset: number, size: number, total: number) {
  return offset + size < total ? String(offset + size) : null;
}
