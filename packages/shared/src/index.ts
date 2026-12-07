import type {
  ResponseScenario,
  RouteResponseMode,
  SequenceEnd,
  SseConfig
} from './runtime-state.js';
import { createDefaultSseConfig } from './runtime-state.js';
import {
  normalizeCassetteMatchMode,
  normalizeTrafficMode,
  type CassetteMatchMode,
  type TrafficMode
} from './cassette.js';

import { normalizeBodyFormat, type BodyFormat } from './body-format.js';

export type { CassetteMatchMode, TrafficMode } from './cassette.js';

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  | 'WS';

export type ResponseMode =
  | 'static'
  | 'script'
  | 'forward-mutate'
  | 'file'
  | 'crud'
  /** SE-1: server-sent events (hand-built list or streaming script). */
  | 'sse';

export type RuleTarget =
  | 'body'
  | 'query'
  | 'header'
  | 'path'
  | 'method'
  | 'cookie';

export type RuleOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'regex'
  | 'null'
  | 'empty';

export interface HeaderKV {
  key: string;
  value: string;
  /** HT-1: false = kept in the editor and saved, but never sent. Absent = enabled. */
  enabled?: boolean;
  /** HT-1: a note for the editor only; never sent. */
  description?: string;
}

/** HT-1: is this header sent? (Absent `enabled` means yes, for older data.) */
export function isHeaderEnabled(h: Pick<HeaderKV, 'enabled'>): boolean {
  return h.enabled !== false;
}

/**
 * Decision 8: an environment base path as "/api/v1": a missing leading
 * slash is added and trailing slashes dropped ("api/v1/" works); "" or "/"
 * means none.
 */
export function normalizeBasePath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // repeated slashes collapse: "//api//v1//" is "/api/v1"
  const t = raw.trim().replace(/\/{2,}/g, '/').replace(/\/+$/, '').replace(/^\/+/, '');
  return t ? `/${t}` : '';
}

/** RFC 9110 field-name: a token. */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function isHeaderName(name: string): boolean {
  return HEADER_TOKEN.test(name);
}

/**
 * M4: why a header row cannot be sent, or null. Names must be RFC 9110
 * tokens; values may not hold control characters (tab aside) and must be
 * Latin-1 (encode anything else, e.g. RFC 8187 or percent-encoding).
 * Key-less rows with no value are notes; disabled rows are never sent, so
 * they are not checked.
 */
export function headerProblem(h: Pick<HeaderKV, 'key' | 'value' | 'enabled'>): string | null {
  if (!isHeaderEnabled(h)) return null;
  const key = h.key ?? '';
  const value = h.value ?? '';
  if (!key) return value ? 'A header with a value needs a name' : null;
  if (!isHeaderName(key)) return `"${key.slice(0, 60)}" is not a valid header name (letters, digits and !#$%&'*+.^_\`|~- only, no spaces)`;
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) return `The value of ${key} has a line break or control character`;
  if (/[^\u0000-\u00ff]/.test(value)) return `The value of ${key} has characters outside Latin-1; percent-encode them`;
  return null;
}

/** M4: the first invalid header in a list, with its index. */
export function findHeaderProblem(headers: unknown): { index: number; key: string; message: string } | null {
  if (!Array.isArray(headers)) return null;
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i] as HeaderKV | null;
    if (!h || typeof h !== 'object') continue;
    const message = headerProblem({ key: String(h.key ?? ''), value: h.value == null ? '' : String(h.value), enabled: h.enabled });
    if (message) return { index: i, key: String(h.key ?? ''), message };
  }
  return null;
}

/**
 * L15: enabled headers grouped by name (case-insensitive, first spelling
 * wins); duplicate rows become multiple values, sent as separate lines.
 */
export function headersToMulti(headers: HeaderKV[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const names = new Map<string, string>();
  for (const h of headers) {
    if (!h.key.trim() || !isHeaderEnabled(h)) continue;
    const lower = h.key.toLowerCase();
    const name = names.get(lower) ?? h.key;
    names.set(lower, name);
    const prev = out[name];
    out[name] = prev === undefined ? h.value : Array.isArray(prev) ? [...prev, h.value] : [prev, h.value];
  }
  return out;
}

/**
 * HT-1: one header list shape from anything older code or clients stored:
 * HeaderKV arrays, a { name: value } record, or "Key: Value" lines (the old
 * free-text editor). Rows with neither key nor value are dropped; `enabled`
 * is kept only when false and `description` only when non-empty.
 */
export function normalizeHeaders(raw: unknown): HeaderKV[] {
  const out: HeaderKV[] = [];
  const push = (key: unknown, value: unknown, enabled?: unknown, description?: unknown) => {
    const k = typeof key === 'string' ? key.trim() : '';
    const v = value == null ? '' : typeof value === 'string' ? value : String(value);
    const d = typeof description === 'string' ? description : '';
    if (!k && !v.trim() && !d.trim()) return;
    out.push({
      key: k,
      value: v,
      ...(enabled === false ? { enabled: false } : {}),
      ...(d.trim() ? { description: d } : {})
    });
  };
  if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const idx = t.indexOf(':');
      const key = idx < 0 ? '' : t.slice(0, idx).trim();
      // M4: a line that is not "Token: value" (a note) is kept as a disabled,
      // key-less row whose description is the line; it is never sent.
      if (!isHeaderName(key)) push('', '', false, t);
      else push(key, t.slice(idx + 1).trim());
    }
    return out;
  }
  if (Array.isArray(raw)) {
    for (const h of raw) {
      if (!h || typeof h !== 'object') continue;
      const r = h as Record<string, unknown>;
      push(r.key ?? r.name, r.value, r.enabled, r.description);
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      // L14: each array element is its own row (Set-Cookie must not be joined)
      if (Array.isArray(v)) for (const item of v) push(k, item);
      else push(k, v);
    }
  }
  return out;
}

export interface ResponseRule {
  id: string;
  target: RuleTarget;
  modifier: string;
  operator: RuleOperator;
  value: string;
  invert?: boolean;
}

export interface RouteResponse {
  id: string;
  label: string;
  enabled: boolean;
  statusCode: number;
  headers: HeaderKV[];
  body: string;
  /**
   * BF-1: editor format of `body` (highlighting, beautify, preview). Never
   * changes what the runtime sends. Optional for older callers; normalized
   * data always has it (inferred from Content-Type, else `raw`).
   */
  bodyFormat?: BodyFormat;
  latencyMs: number;
  /** When true, this response is used randomly among enabled ones if no rules match */
  isDefault: boolean;
  rules: ResponseRule[];
  rulesOperator: 'AND' | 'OR';
  mode: ResponseMode;
  script?: ScriptConfig;
  forwardMutate?: ForwardMutateConfig;
  filePath?: string;
  databucketId?: string;
  /** SQ-4: scenario state this response requires / moves to. */
  scenario?: ResponseScenario;
  /** SE-2: events for `mode: 'sse'`. */
  sse?: SseConfig;
}

export interface ScriptConfig {
  source: string;
}

export interface ForwardMutateConfig {
  originBaseUrl: string;
  originPath?: string;
  forwardHeaders?: boolean;
  script: ScriptConfig;
  faults?: {
    delayMs?: number;
    timeoutMs?: number;
    dropConnection?: boolean;
  };
}

export interface RouteDefinition {
  id: string;
  type: 'http' | 'ws' | 'crud';
  method: HttpMethod;
  /** Route path (RP-1): literal text plus `:name` / `{name}` params; see docs/route-paths.md */
  path: string;
  enabled: boolean;
  documentation?: string;
  /** Optional folder grouping in the studio tree */
  folderId?: string | null;
  responses: RouteResponse[];
  /** Streaming interval for WS routes (ms) */
  wsStreamingIntervalMs?: number;
  /** SQ-1: `rules` (default), `sequential` or `random` (explicit). */
  responseMode?: RouteResponseMode;
  /** SQ-2: end-of-list behaviour for `sequential`. */
  sequenceEnd?: SequenceEnd;
  /** SQ-1: seed for `random`, so runs can be reproduced. */
  randomSeed?: string;
  /**
   * TI-1: sample request for Try it, e.g. from an OpenAPI requestBody.
   * Studio-only: the mock never reads it. Absent on older data.
   */
  requestSample?: RouteRequestSample;
}

export interface RouteRequestSample {
  contentType: string;
  body: string;
}

/** TI-1: keep a request sample only when it has a non-empty string body. */
export function normalizeRequestSample(raw: unknown): RouteRequestSample | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { body, contentType } = raw as { body?: unknown; contentType?: unknown };
  if (typeof body !== 'string' || !body.trim()) return undefined;
  const ct = typeof contentType === 'string' && contentType.trim() ? contentType.trim() : 'application/json';
  return { contentType: ct, body };
}

export interface FolderDefinition {
  id: string;
  name: string;
  /** Display order within the environment (lower first). */
  sortOrder: number;
}

/** Folder order is the array order (FD-1); kept for older call sites. */
export function compareFoldersByOrder(a: FolderDefinition, b: FolderDefinition) {
  return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
}

/**
 * FD-1 / CM-2: array order is the only source of truth. Drops malformed
 * entries and duplicate ids, then rewrites sortOrder to 0..n-1.
 */
export function normalizeFolders(
  folders: FolderDefinition[] | undefined | null
): FolderDefinition[] {
  const list = Array.isArray(folders) ? folders : [];
  const seen = new Set<string>();
  const out: FolderDefinition[] = [];
  for (const f of list as unknown[]) {
    if (!f || typeof f !== 'object') continue;
    const { id, name } = f as { id?: unknown; name?: unknown };
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue;
    if (typeof name !== 'string') continue;
    seen.add(id);
    out.push({ id, name, sortOrder: out.length });
  }
  return out;
}

export interface DataBucket {
  id: string;
  name: string;
  documentation?: string;
  /** JSON string seed / current state */
  value: string;
}

export interface CallbackDefinition {
  id: string;
  name: string;
  method: HttpMethod;
  uri: string;
  headers: HeaderKV[];
  body: string;
  delayMs: number;
  enabled: boolean;
}

export interface ProxySettings {
  enabled: boolean;
  upstreamBaseUrl: string;
  removePrefix?: boolean;
}

export interface TlsSettings {
  enabled: boolean;
  certPath?: string;
  keyPath?: string;
  passphrase?: string;
}

/** Which mock protocol adapters are enabled on an environment */
export type ProtocolKind = 'rest' | 'graphql' | 'soap' | 'grpc';

export interface GraphQLOperationMock {
  id: string;
  /** GraphQL operation name (e.g. GetUser). Empty = anonymous / default. */
  operationName: string;
  operationType?: 'query' | 'mutation' | 'subscription';
  /** JSON object returned as `data` (or full GraphQL result if `raw` is true) */
  data: string;
  /** When true, `data` is the full `{ data, errors }` payload */
  raw?: boolean;
  enabled?: boolean;
}

export interface GraphQLProtocolConfig {
  enabled: boolean;
  /** HTTP path mounted on the REST mock server */
  path: string;
  /** GraphQL SDL */
  sdl: string;
  introspection?: boolean;
  operations: GraphQLOperationMock[];
}

export interface SoapOperationMock {
  id: string;
  /** Operation / body element local name, e.g. GetQuote */
  name: string;
  /** Optional SOAPAction header value to match */
  soapAction?: string;
  /** Response XML body (envelope or inner fragment) */
  responseXml: string;
  statusCode?: number;
  enabled?: boolean;
}

export interface SoapProtocolConfig {
  enabled: boolean;
  /** HTTP path for SOAP endpoint */
  path: string;
  /** Optional WSDL document (served at path?wsdl) */
  wsdl?: string;
  operations: SoapOperationMock[];
}

export interface GrpcMethodMock {
  id: string;
  /** Fully-qualified service name, e.g. helloworld.Greeter */
  service: string;
  /** RPC method name, e.g. SayHello */
  method: string;
  /** JSON response message (unary / client-stream). For server/bidi streams, use a JSON array. */
  responseJson: string;
  enabled?: boolean;
}

export interface GrpcTlsConfig {
  enabled: boolean;
  certPath?: string;
  keyPath?: string;
  /** Optional CA for requiring client certs (mTLS) */
  caPath?: string;
}

export interface GrpcProtocolConfig {
  enabled: boolean;
  /** Dedicated gRPC listen port (HTTP/2). Defaults to env.port + 1000 when unset. */
  port?: number;
  /** Concatenated .proto file contents */
  proto: string;
  methods: GrpcMethodMock[];
  /** gRPC Server Reflection (grpcurl / BloomRPC discovery). Default true. */
  reflection?: boolean;
  /** Optional TLS for the gRPC listener */
  tls?: GrpcTlsConfig;
}

export interface EnvironmentProtocols {
  graphql: GraphQLProtocolConfig;
  soap: SoapProtocolConfig;
  grpc: GrpcProtocolConfig;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
}

export interface Workspace {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  /** Department / team label, e.g. payments, logistics */
  department: string;
  /** A4: hosts RECORD/proxy/forward-mutate/callbacks may reach in server mode. Empty denies. */
  egressAllowList?: string[];
  /** D-3 / A6: version of the environment order (If-Match on reorder). */
  envOrderVersion?: number;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentDefinition {
  id: string;
  /** Owning workspace (control-plane tenancy) */
  workspaceId?: string | null;
  name: string;
  /** Display order within a workspace (lower first). */
  sortOrder: number;
  port: number;
  hostname: string;
  endpointPrefix: string;
  cors: boolean;
  latencyMs: number;
  headers: HeaderKV[];
  proxy: ProxySettings;
  tls: TlsSettings;
  /**
   * Env-level traffic: mock (routes + proxy), record (cassette), replay (cassette).
   * Matched routes always win; cassette/proxy apply to unmatched traffic.
   */
  trafficMode: TrafficMode;
  /** Upstream base URL used when trafficMode is `record`. */
  cassetteTargetBaseUrl: string;
  /** A3: replay matching; `occurrence` default, `strict` state chain opt-in. */
  cassetteMatchMode: CassetteMatchMode;
  /** GraphQL / SOAP / gRPC adapters (REST routes remain in `routes`) */
  protocols: EnvironmentProtocols;
  folders: FolderDefinition[];
  routes: RouteDefinition[];
  data: DataBucket[];
  callbacks: CallbackDefinition[];
  createdAt: string;
  updatedAt: string;
  /** A6: optimistic-concurrency version, bumped on every content save; sent as ETag. */
  version: number;
  /** RB-6: restore scenario/sequence positions after a restart (default off). */
  restoreRuntimeState?: boolean;
}

/** Stable list order: sortOrder ASC, then name. */
export function compareEnvironmentsByOrder(
  a: EnvironmentDefinition,
  b: EnvironmentDefinition
) {
  const ao = a.sortOrder ?? 0;
  const bo = b.sortOrder ?? 0;
  if (ao !== bo) return ao - bo;
  return (a.name || '').localeCompare(b.name || '');
}

export type CacheSyncEvent =
  | { type: 'environment.upsert'; environmentId: string; workspaceId?: string | null }
  | { type: 'environment.delete'; environmentId: string }
  | { type: 'environment.reload'; environmentId: string }
  | { type: 'workspaces.reload' }
  | { type: 'cache.flush' }
  /** R3-1: a credential was revoked or a principal disabled; re-check open SSE streams. */
  | { type: 'auth.revoked' };

export type AuthRole = 'admin' | 'editor' | 'viewer';

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** Prefix only — never return the full secret after create */
  keyPrefix: string;
  role: AuthRole;
  organizationId?: string | null;
  workspaceId?: string | null;
  createdAt: string;
  lastUsedAt?: string | null;
  /**
   * MCP M3: `personal` tokens (Studio "API tokens") and the `desktop` local
   * token carry scopes and an expiry; legacy admin-issued `api-key` records
   * have neither and keep their role-only behaviour.
   */
  kind?: 'api-key' | 'personal' | 'desktop';
  scopes?: ApiTokenScope[] | null;
  expiresAt?: string | null;
  /** Principal that created the token (audit attribution, role cap). */
  createdBy?: string | null;
}

export interface GatewayRouteInfo {
  environmentId: string;
  /** Path prefix on the gateway, e.g. /m/<id> */
  pathPrefix: string;
  /** Upstream mock base when running on this or another pod */
  upstream?: string;
  running: boolean;
}

export interface RequestLogEntry {
  id: string;
  environmentId: string;
  timestamp: string;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  matchedRouteId?: string;
  matchedResponseId?: string;
  mode?:
    | ResponseMode
    | 'proxy'
    | 'unhandled'
    | 'ws'
    | 'graphql'
    | 'soap'
    | 'grpc'
    | 'record'
    | 'replay'
    /** N-11: an outbound callback delivery (path is the callback URI). */
    | 'callback';
  requestHeaders: Record<string, string | string[] | undefined>;
  requestQuery?: Record<string, unknown>;
  requestBody?: unknown;
  responseHeaders: Record<string, string | number | string[] | undefined>;
  responseBody?: unknown;
  upstream?: {
    statusCode: number;
    body?: unknown;
    error?: string;
  };
  fault?: string;
  error?: string;
}

export interface RuntimeStatus {
  environmentId: string;
  running: boolean;
  port: number;
  baseUrl?: string;
  startedAt?: string;
  protocol?: 'http' | 'https';
  /** Stable gateway URL when using /m/:id proxy */
  gatewayPath?: string;
  /** gRPC listen port when protocols.grpc.enabled */
  grpcPort?: number;
  grpcBaseUrl?: string;
  /** D-2: address the mock listener is bound to (127.0.0.1 in desktop mode). */
  bindHost?: string;
  /** A2 / D-4: current replay session epoch (also sent as X-Mockora-Session). */
  sessionEpoch?: string;
  /** A2: fencing token of the lease this instance serves under (shared mode). */
  fencingToken?: number;
  /** RP-1: enabled routes the router could not take; the rest of the env still serves. */
  skippedRoutes?: SkippedRoute[];
}

/** RP-1: a route left out of the running mock, with the reason. */
export interface SkippedRoute {
  routeId: string;
  method: string;
  path: string;
  reason: 'invalid_route_path';
  message: string;
}

export type StudioEvent =
  | {
      type: 'environment.changed';
      environmentId: string;
      workspaceId?: string | null;
    }
  | { type: 'environment.deleted'; environmentId: string }
  | { type: 'runtime.status'; statuses: RuntimeStatus[] }
  | { type: 'log.entry'; entry: RequestLogEntry }
  | { type: 'log.cleared'; environmentId: string }
  | { type: 'heartbeat'; at: string };

export function headersToRecord(headers: HeaderKV[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    if (h.key.trim() && isHeaderEnabled(h)) out[h.key] = h.value;
  }
  return out;
}

export function createDefaultResponse(
  partial?: Partial<RouteResponse>
): RouteResponse {
  const headers = partial?.headers !== undefined
    ? normalizeHeaders(partial.headers)
    : [{ key: 'Content-Type', value: 'application/json' }];
  return {
    id: partial?.id ?? crypto.randomUUID(),
    label: partial?.label ?? 'Response',
    enabled: partial?.enabled ?? true,
    statusCode: partial?.statusCode ?? 200,
    headers,
    body:
      partial?.body ??
      JSON.stringify({ message: 'ok', at: '{{now}}' }, null, 2),
    bodyFormat: normalizeBodyFormat(partial?.bodyFormat, headers),
    latencyMs: partial?.latencyMs ?? 0,
    isDefault: partial?.isDefault ?? true,
    rules: partial?.rules ?? [],
    rulesOperator: partial?.rulesOperator ?? 'OR',
    mode: partial?.mode ?? 'static',
    script: partial?.script,
    forwardMutate: partial?.forwardMutate,
    filePath: partial?.filePath,
    databucketId: partial?.databucketId,
    ...(normalizeScenario(partial?.scenario) ? { scenario: normalizeScenario(partial?.scenario) } : {}),
    ...(partial?.mode === 'sse' || partial?.sse ? { sse: createDefaultSseConfig(partial?.sse) } : {})
  };
}

/** SQ-4: a scenario needs a name; empty states mean "any" / "unchanged". */
export function normalizeScenario(raw: unknown): ResponseScenario | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name) return undefined;
  const requiredState = typeof r.requiredState === 'string' ? r.requiredState.trim() : '';
  const newState = typeof r.newState === 'string' ? r.newState.trim() : '';
  return {
    name,
    ...(requiredState ? { requiredState } : {}),
    ...(newState ? { newState } : {})
  };
}

/** SQ-1 / Q8: legacy routes without a mode behave as `rules`. */
export function normalizeRouteResponseMode(raw: unknown): RouteResponseMode {
  return raw === 'sequential' || raw === 'random' ? raw : 'rules';
}

export function normalizeSequenceEnd(raw: unknown): SequenceEnd {
  return raw === 'stick-on-last' || raw === '404' ? raw : 'loop';
}

/** Route-level §14 fields, only written when they differ from the defaults. */
function routeModeFields(partial: Partial<RouteDefinition> | undefined) {
  const responseMode = normalizeRouteResponseMode(partial?.responseMode);
  const requestSample = normalizeRequestSample(partial?.requestSample);
  return {
    ...(requestSample ? { requestSample } : {}),
    ...(responseMode !== 'rules' ? { responseMode } : {}),
    ...(responseMode === 'sequential'
      ? { sequenceEnd: normalizeSequenceEnd(partial?.sequenceEnd) }
      : {}),
    ...(responseMode === 'random' && partial?.randomSeed !== undefined && partial.randomSeed !== ''
      ? { randomSeed: String(partial.randomSeed) }
      : {})
  };
}

export function createDefaultRoute(
  partial?: Partial<RouteDefinition>
): RouteDefinition {
  return {
    id: partial?.id ?? crypto.randomUUID(),
    type: partial?.type ?? 'http',
    method: partial?.method ?? 'GET',
    path: partial?.path ?? '/new-route',
    enabled: partial?.enabled ?? true,
    documentation: partial?.documentation ?? '',
    folderId: partial?.folderId ?? null,
    responses: partial?.responses ?? [createDefaultResponse()],
    wsStreamingIntervalMs: partial?.wsStreamingIntervalMs,
    ...routeModeFields(partial)
  };
}

export function createDefaultGraphQLConfig(
  partial?: Partial<GraphQLProtocolConfig>
): GraphQLProtocolConfig {
  return {
    enabled: partial?.enabled ?? false,
    path: partial?.path ?? '/graphql',
    sdl: partial?.sdl ?? '',
    introspection: partial?.introspection ?? true,
    operations: partial?.operations ?? []
  };
}

/** Starter GraphQL schema + ops — applied when the user adds GraphQL. */
export function createSampleGraphQLConfig(
  partial?: Partial<GraphQLProtocolConfig>
): GraphQLProtocolConfig {
  return createDefaultGraphQLConfig({
    enabled: true,
    path: '/graphql',
    sdl: `type User {
  id: ID!
  name: String!
}

type Query {
  hello: String!
  user(id: ID!): User
}
`,
    introspection: true,
    operations: [
      {
        id: crypto.randomUUID(),
        operationName: 'Hello',
        operationType: 'query',
        data: JSON.stringify({ hello: 'Hello from Mockora GraphQL' }, null, 2),
        enabled: true
      },
      {
        id: crypto.randomUUID(),
        operationName: '',
        operationType: 'query',
        data: JSON.stringify(
          { hello: 'Hello from Mockora GraphQL', user: { id: '1', name: 'Ada' } },
          null,
          2
        ),
        enabled: true
      }
    ],
    ...partial
  });
}

export function createDefaultSoapConfig(
  partial?: Partial<SoapProtocolConfig>
): SoapProtocolConfig {
  return {
    enabled: partial?.enabled ?? false,
    path: partial?.path ?? '/soap',
    wsdl: partial?.wsdl ?? '',
    operations: partial?.operations ?? []
  };
}

/** Starter SOAP op — applied when the user adds SOAP. */
export function createSampleSoapConfig(
  partial?: Partial<SoapProtocolConfig>
): SoapProtocolConfig {
  return createDefaultSoapConfig({
    enabled: true,
    path: '/soap',
    wsdl: '',
    operations: [
      {
        id: crypto.randomUUID(),
        name: 'GetQuote',
        soapAction: 'GetQuote',
        responseXml: `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <GetQuoteResponse>
      <symbol>MOCK</symbol>
      <price>42.00</price>
    </GetQuoteResponse>
  </soap:Body>
</soap:Envelope>`,
        statusCode: 200,
        enabled: true
      }
    ],
    ...partial
  });
}

export function createDefaultGrpcConfig(
  partial?: Partial<GrpcProtocolConfig>
): GrpcProtocolConfig {
  return {
    enabled: partial?.enabled ?? false,
    port: partial?.port,
    reflection: partial?.reflection ?? true,
    tls: partial?.tls ?? { enabled: false },
    proto: partial?.proto ?? '',
    methods: partial?.methods ?? []
  };
}

/** Starter proto + methods — applied when the user adds gRPC. */
export function createSampleGrpcConfig(
  partial?: Partial<GrpcProtocolConfig>
): GrpcProtocolConfig {
  return createDefaultGrpcConfig({
    enabled: true,
    reflection: true,
    tls: { enabled: false },
    proto: `syntax = "proto3";
package helloworld;

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc SayHelloStream (HelloRequest) returns (stream HelloReply);
}

message HelloRequest {
  string name = 1;
}
message HelloReply {
  string message = 1;
}
`,
    methods: [
      {
        id: crypto.randomUUID(),
        service: 'helloworld.Greeter',
        method: 'SayHello',
        responseJson: JSON.stringify({ message: 'Hello from Mockora gRPC' }, null, 2),
        enabled: true
      },
      {
        id: crypto.randomUUID(),
        service: 'helloworld.Greeter',
        method: 'SayHelloStream',
        responseJson: JSON.stringify(
          [
            { message: 'Hello from Mockora gRPC (1/2)' },
            { message: 'Hello from Mockora gRPC (2/2)' }
          ],
          null,
          2
        ),
        enabled: true
      }
    ],
    ...partial
  });
}

export function createDefaultProtocols(
  partial?: Partial<EnvironmentProtocols>
): EnvironmentProtocols {
  return {
    graphql: createDefaultGraphQLConfig(partial?.graphql),
    soap: createDefaultSoapConfig(partial?.soap),
    grpc: createDefaultGrpcConfig(partial?.grpc)
  };
}

/** Sample protocol fixtures for tests and first-time “+ Mock” seeding. */
export function createSampleProtocols(
  partial?: Partial<EnvironmentProtocols>
): EnvironmentProtocols {
  return {
    graphql: createSampleGraphQLConfig(partial?.graphql),
    soap: createSampleSoapConfig(partial?.soap),
    grpc: createSampleGrpcConfig(partial?.grpc)
  };
}

export type ProtocolWorkspaceKind = 'graphql' | 'soap' | 'grpc';

/**
 * Enable a protocol. If it has no schema/ops yet, seed a fresh sample starter.
 */
export function enableProtocol(
  protocols: EnvironmentProtocols | undefined,
  kind: ProtocolWorkspaceKind
): EnvironmentProtocols {
  const base = protocols ?? createDefaultProtocols();
  if (kind === 'graphql') {
    const empty =
      !base.graphql.sdl.trim() && base.graphql.operations.length === 0;
    return {
      ...base,
      graphql: empty
        ? createSampleGraphQLConfig({ enabled: true })
        : { ...base.graphql, enabled: true }
    };
  }
  if (kind === 'soap') {
    const empty =
      !base.soap.wsdl?.trim() && base.soap.operations.length === 0;
    return {
      ...base,
      soap: empty
        ? createSampleSoapConfig({ enabled: true })
        : { ...base.soap, enabled: true }
    };
  }
  const empty = !base.grpc.proto.trim() && base.grpc.methods.length === 0;
  return {
    ...base,
    grpc: empty
      ? createSampleGrpcConfig({
          enabled: true,
          port: base.grpc.port,
          reflection: base.grpc.reflection,
          tls: base.grpc.tls
        })
      : { ...base.grpc, enabled: true }
  };
}

export function createBlankGraphQLOperation(): GraphQLOperationMock {
  return {
    id: crypto.randomUUID(),
    operationName: 'NewQuery',
    operationType: 'query',
    data: '{\n  \n}',
    enabled: true
  };
}

export function createBlankSoapOperation(): SoapOperationMock {
  return {
    id: crypto.randomUUID(),
    name: 'NewOperation',
    soapAction: '',
    responseXml: `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <NewOperationResponse/>
  </soap:Body>
</soap:Envelope>`,
    statusCode: 200,
    enabled: true
  };
}

export function createBlankGrpcMethod(): GrpcMethodMock {
  return {
    id: crypto.randomUUID(),
    service: 'helloworld.Greeter',
    method: 'NewMethod',
    responseJson: '{\n  "message": ""\n}',
    enabled: true
  };
}

/**
 * First enable → sample starter. Already on → append a blank op/method.
 * Returns the new/focused item id when an item was added or seeded.
 */
export function addOrEnableProtocol(
  protocols: EnvironmentProtocols | undefined,
  kind: ProtocolWorkspaceKind
): { protocols: EnvironmentProtocols; itemId: string | null; created: boolean } {
  const base = protocols ?? createDefaultProtocols();
  if (kind === 'graphql') {
    if (!base.graphql.enabled) {
      const next = enableProtocol(base, 'graphql');
      return {
        protocols: next,
        itemId: next.graphql.operations[0]?.id ?? null,
        created: true
      };
    }
    const op = createBlankGraphQLOperation();
    return {
      protocols: {
        ...base,
        graphql: {
          ...base.graphql,
          operations: [...base.graphql.operations, op]
        }
      },
      itemId: op.id,
      created: true
    };
  }
  if (kind === 'soap') {
    if (!base.soap.enabled) {
      const next = enableProtocol(base, 'soap');
      return {
        protocols: next,
        itemId: next.soap.operations[0]?.id ?? null,
        created: true
      };
    }
    const op = createBlankSoapOperation();
    return {
      protocols: {
        ...base,
        soap: {
          ...base.soap,
          operations: [...base.soap.operations, op]
        }
      },
      itemId: op.id,
      created: true
    };
  }
  if (!base.grpc.enabled) {
    const next = enableProtocol(base, 'grpc');
    return {
      protocols: next,
      itemId: next.grpc.methods[0]?.id ?? null,
      created: true
    };
  }
  const method = createBlankGrpcMethod();
  return {
    protocols: {
      ...base,
      grpc: {
        ...base.grpc,
        methods: [...base.grpc.methods, method]
      }
    },
    itemId: method.id,
    created: true
  };
}

export function createDefaultEnvironment(
  partial?: Partial<EnvironmentDefinition>
): EnvironmentDefinition {
  const now = new Date().toISOString();
  return {
    id: partial?.id ?? crypto.randomUUID(),
    workspaceId: partial?.workspaceId ?? null,
    name: partial?.name ?? 'Local mock',
    sortOrder: partial?.sortOrder ?? 0,
    port: partial?.port ?? 3001,
    hostname: partial?.hostname ?? '0.0.0.0',
    endpointPrefix: normalizeBasePath(partial?.endpointPrefix),
    cors: partial?.cors ?? true,
    latencyMs: partial?.latencyMs ?? 0,
    headers: partial?.headers !== undefined ? normalizeHeaders(partial.headers) : [],
    proxy: partial?.proxy ?? {
      enabled: false,
      upstreamBaseUrl: '',
      removePrefix: false
    },
    tls: partial?.tls ?? { enabled: false },
    trafficMode: normalizeTrafficMode(partial?.trafficMode),
    cassetteTargetBaseUrl: partial?.cassetteTargetBaseUrl ?? '',
    cassetteMatchMode: normalizeCassetteMatchMode(partial?.cassetteMatchMode),
    protocols: createDefaultProtocols(partial?.protocols),
    folders: normalizeFolders(partial?.folders),
    routes: partial?.routes ?? [],
    data: partial?.data ?? [],
    callbacks: partial?.callbacks ?? [],
    createdAt: partial?.createdAt ?? now,
    updatedAt: partial?.updatedAt ?? now,
    version: normalizeVersion(partial?.version),
    ...(partial?.restoreRuntimeState === true ? { restoreRuntimeState: true } : {})
  };
}

/** A6: versions are positive integers; anything else (legacy data) is version 1. */
export function normalizeVersion(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : 1;
}

/** Response modes whose status/headers/body come from the handler (A7). */
export function isHandlerResponseMode(mode: ResponseMode | undefined) {
  return mode === 'script' || mode === 'forward-mutate';
}

/**
 * A7 / ED-2: script and forward-mutate responses do not keep the static
 * Status, Headers and Body. They are stripped on save so the runtime can
 * never fall back to hidden values (ED-1).
 */
export function stripHiddenResponseFields(response: RouteResponse): RouteResponse {
  if (!isHandlerResponseMode(response.mode)) return response;
  return { ...response, statusCode: 200, headers: [], body: '' };
}

export const DEFAULT_SCRIPT_TEMPLATE = `export default async function handler(event, context) {
  const { method, path, headers, query, body } = event;

  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: { message: 'Hello from Mockora script', method, path, query, body }
  };
}
`;

export const DEFAULT_FORWARD_MUTATE_TEMPLATE = `export default async function handler(event, context) {
  const upstream = context.upstreamResponse;

  if (!upstream) {
    return { statusCode: 502, body: { error: 'No upstream response' } };
  }

  // Example: force unknown payment status
  // if (event.body?.cardLast4 === '4242') {
  //   return { statusCode: 200, body: { ...upstream.body, status: 'unknown' } };
  // }

  // Example: simulate timeout
  // if (event.body?.cardLast4 === '0000') {
  //   await context.faults.timeout({ afterMs: 30000 });
  // }

  return {
    statusCode: upstream.statusCode,
    headers: upstream.headers,
    body: upstream.body
  };
}
`;

/** Migrate older scaffold shapes into the current model */
export function normalizeEnvironment(raw: any): EnvironmentDefinition {
  const base = createDefaultEnvironment({
    id: raw.id,
    workspaceId: raw.workspaceId ?? null,
    name: raw.name,
    sortOrder:
      typeof raw.sortOrder === 'number'
        ? raw.sortOrder
        : typeof raw.sort_order === 'number'
          ? raw.sort_order
          : 0,
    port: raw.port,
    hostname: raw.hostname,
    endpointPrefix: normalizeBasePath(raw.endpointPrefix),
    cors: raw.cors,
    latencyMs: raw.latencyMs,
    headers: raw.headers,
    proxy: raw.proxy,
    tls: raw.tls,
    // CM-1: legacy environments default to mock / occurrence
    trafficMode: normalizeTrafficMode(raw.trafficMode),
    cassetteTargetBaseUrl:
      typeof raw.cassetteTargetBaseUrl === 'string'
        ? raw.cassetteTargetBaseUrl.trim()
        : '',
    cassetteMatchMode: normalizeCassetteMatchMode(raw.cassetteMatchMode),
    protocols: raw.protocols,
    folders: normalizeFolders(raw.folders),
    data: raw.data,
    callbacks: raw.callbacks,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    version: raw.version,
    restoreRuntimeState: raw.restoreRuntimeState === true,
    routes: []
  });

  const routes: RouteDefinition[] = (raw.routes ?? []).map((route: any) => {
    if (Array.isArray(route.responses)) {
      return {
        id: route.id ?? crypto.randomUUID(),
        type: route.type ?? (route.method === 'WS' ? 'ws' : 'http'),
        method: route.method ?? 'GET',
        path: route.path ?? '/',
        enabled: route.enabled ?? true,
        documentation: route.documentation ?? '',
        folderId: route.folderId ?? null,
        responses: route.responses.map((r: any) =>
          stripHiddenResponseFields(createDefaultResponse(r))
        ),
        wsStreamingIntervalMs: route.wsStreamingIntervalMs,
        ...routeModeFields(route)
      } satisfies RouteDefinition;
    }

    // Legacy single-mode route → one response
    const mode: ResponseMode = route.mode ?? 'static';
    return createDefaultRoute({
      id: route.id,
      method: route.method ?? 'GET',
      path: route.path ?? '/',
      enabled: route.enabled ?? true,
      documentation: route.documentation,
      type: route.method === 'WS' ? 'ws' : mode === 'crud' ? 'crud' : 'http',
      responses: [
        stripHiddenResponseFields(createDefaultResponse({
          mode,
          statusCode: route.staticResponse?.statusCode ?? 200,
          headers: Object.entries(route.staticResponse?.headers ?? {
            'Content-Type': 'application/json'
          }).map(([key, value]) => ({ key, value: String(value) })),
          body: route.staticResponse?.body ?? '{}',
          latencyMs: route.staticResponse?.latencyMs ?? 0,
          script: route.script,
          forwardMutate: route.forwardMutate,
          filePath: route.filePath,
          databucketId: route.databucketId
        }))
      ]
    });
  });

  return { ...base, routes: routes.length ? routes : base.routes };
}

export * from './runtime-state.js';
export * from './api-tokens.js';
export * from './sharing.js';
export * from './theme.js';
import type { ApiTokenScope } from './api-tokens.js';

export {
  BODY_FORMAT_CONTENT_TYPES,
  BODY_FORMAT_LABELS,
  BODY_FORMATS,
  contentTypeMatchesFormat,
  findContentType,
  inferBodyFormat,
  isBodyFormat,
  normalizeBodyFormat,
  type BodyFormat
} from './body-format.js';

export {
  normalizeHandlerSource,
  validateHandlerScript,
  type ScriptValidateResult
} from './script-validate.js';

export {
  CAPTURED_REQUEST_HEADERS,
  CASSETTE_LIMITS,
  createEmptyCassette,
  decodedBodyLength,
  DEFAULT_REDACTED_QUERY_PARAMS,
  DEFAULT_REDACTED_REQUEST_HEADERS,
  interactionBytes,
  isSafeEnvironmentId,
  normalizeCassette,
  normalizeCassetteMatchMode,
  normalizeRequestPath,
  normalizeTrafficMode,
  rechainStates,
  REDACTED,
  validateCassetteDocument,
  type CassetteDocument,
  type CassetteInteraction,
  type CassetteLimits,
  type CassetteRequestCapture,
  type CassetteResponseCapture,
  type CassetteValidation
} from './cassette.js';

export * from './redact.js';
export * from './route-path.js';
