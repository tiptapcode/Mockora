import YAML from 'yaml';
import {
  createDefaultResponse,
  createDefaultRoute,
  type EnvironmentDefinition,
  type HttpMethod,
  type RouteDefinition,
  type RouteRequestSample,
  type RouteResponse,
  fromOpenApiPath,
  routePathShape,
  toOpenApiPath
} from '@mockora/shared';
import { checkRoutePath } from './route-path-check.js';
import {
  deref,
  exactInteger,
  IMPORT_LIMITS,
  OpenApiImportError,
  SampleBudget,
  sampleFromSchema,
  serializeSample
} from './openapi-sample.js';

export { IMPORT_LIMITS, OpenApiImportError } from './openapi-sample.js';
export type { OpenApiImportErrorCode } from './openapi-sample.js';

function methodsFromOps(ops: Record<string, unknown>): HttpMethod[] {
  const allowed: HttpMethod[] = [
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'HEAD',
    'OPTIONS'
  ];
  return Object.keys(ops)
    .map((k) => k.toUpperCase())
    .filter((k): k is HttpMethod => allowed.includes(k as HttpMethod));
}

export interface OpenApiImportSummary {
  /** Spec flavour detected. */
  spec: 'openapi-3.0' | 'openapi-3.1' | 'swagger-2' | 'unknown';
  routes: number;
  responses: number;
  /** Responses whose body came from an example in the spec. */
  fromExample: number;
  /** Responses whose body was generated from a schema. */
  fromSchema: number;
  /** Responses sent with an empty body: 204 / 205 / 304, and 201 / 202 / 3xx / HEAD with no content declared. */
  empty: number;
  /**
   * "METHOD /path status" for responses whose spec has no example or schema
   * for a body it does declare (or declares none on a status that normally
   * has one). They get a labelled placeholder body, not made-up data.
   */
  placeholders: string[];
  /** TI-1: routes that got a Try it request sample from the spec. */
  requestSamples: number;
  /** U1: set by the server merge: matching routes left alone / refreshed. */
  skipped?: string[];
  replaced?: string[];
}

export interface OpenApiImportResult {
  environment: EnvironmentDefinition;
  /** Only the routes this import added (environment.routes ends with them). */
  routes: RouteDefinition[];
  summary: OpenApiImportSummary;
}

/**
 * L1 / B2: parse a spec or throw OpenApiImportError (invalid_spec,
 * import_too_large). Integers past 2^53 keep their exact digits (L2).
 */
export function parseOpenApiSource(source: unknown): Record<string, any> {
  if (typeof source !== 'string' || !source.trim()) throw new OpenApiImportError('invalid_spec', 'The OpenAPI source is empty');
  if (Buffer.byteLength(source, 'utf8') > IMPORT_LIMITS.sourceBytes) {
    throw new OpenApiImportError('import_too_large', `The OpenAPI source is larger than ${IMPORT_LIMITS.sourceBytes / 1024 / 1024} MB`);
  }
  let doc: unknown;
  try {
    doc = source.trim().startsWith('{')
      ? JSON.parse(source, (_k, v, ctx?: { source?: string }) =>
          typeof v === 'number' && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/.test(ctx.source) ? exactInteger(ctx.source) : v
        )
      : YAML.parse(
          source,
          (_k, v) => (typeof v === 'bigint' ? (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : exactInteger(v.toString())) : v),
          { intAsBigInt: true, maxAliasCount: IMPORT_LIMITS.yamlAliases, prettyErrors: false }
        );
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n')[0]!.slice(0, 200) : 'parse error';
    throw new OpenApiImportError('invalid_spec', `The OpenAPI source is not valid JSON or YAML: ${why}`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new OpenApiImportError('invalid_spec', 'The OpenAPI source is not a JSON or YAML object');
  }
  return doc as Record<string, any>;
}

/** B2: byte accounting for generated bodies. */
class BodyBytes {
  private total = 0;
  check(where: string, body: string) {
    const n = Buffer.byteLength(body, 'utf8');
    if (n > IMPORT_LIMITS.bodyBytes) {
      throw new OpenApiImportError('import_too_large', `${where}: the body is larger than ${IMPORT_LIMITS.bodyBytes / 1024} KB`);
    }
    this.total += n;
    if (this.total > IMPORT_LIMITS.totalBytes) {
      throw new OpenApiImportError('import_too_large', `the imported bodies are larger than ${IMPORT_LIMITS.totalBytes / 1024 / 1024} MB in total`);
    }
    return body;
  }
}

/** OI-1: a status key ("200", "2XX", "default") as a number, or null to skip. */
function statusOf(key: string, hasOthers: boolean): number | null {
  if (/^[1-5]\d\d$/.test(key)) return Number(key);
  const range = /^([1-5])XX$/i.exec(key);
  if (range) return Number(range[1]) * 100;
  if (key === 'default') return hasOthers ? 500 : 200;
  return null;
}

/** Prefer JSON, then any +json, then the first declared media type. */
function pickMediaType(types: string[]): string | undefined {
  return (
    types.find((t) => t.split(';')[0]!.trim().toLowerCase() === 'application/json') ??
    types.find((t) => /\+json\b/i.test(t)) ??
    types[0]
  );
}

function refName(node: unknown): string | undefined {
  const ref = (node as { $ref?: unknown })?.$ref;
  return typeof ref === 'string' ? ref.split('/').pop() : undefined;
}

type Built = { contentType?: string; body: string; source: 'example' | 'schema' | 'placeholder' | 'empty' };

/** Statuses that never carry a body. */
const NO_BODY = new Set([204, 205, 304]);

/**
 * Statuses whose spec entry usually says nothing about a body: created and
 * accepted calls, and redirects. With no content declared, these are empty
 * rather than a placeholder (HEAD is always empty).
 */
function emptyWhenUndeclared(status: number, method: string): boolean {
  return status === 201 || status === 202 || (status >= 300 && status < 400) || method === 'HEAD';
}

/**
 * The body for a response the spec gives nothing to build from. It is plainly
 * not data, so nobody mistakes it for a real payload, and it names the status
 * so the gap is easy to find.
 */
export function placeholderBody(statusKey: string): string {
  return JSON.stringify({ _mockora: 'placeholder', reason: `spec has no example or schema for ${statusKey}` }, null, 2);
}

function buildResponse(
  doc: any,
  swagger2: boolean,
  op: any,
  rawResponse: any,
  /** True when an undeclared body means "no body" (201, 202, redirects, HEAD). */
  emptyIfUndeclared: boolean,
  placeholder: string,
  budget: SampleBudget
): Built {
  const undeclared = (): Built =>
    emptyIfUndeclared ? { body: '', source: 'empty' } : { contentType: 'application/json', body: placeholder, source: 'placeholder' };
  const response = deref<any>(doc, rawResponse) ?? {};
  if (swagger2) {
    const produces: string[] = op.produces ?? doc.produces ?? ['application/json'];
    const exampleTypes = Object.keys(response.examples ?? {});
    const ct = pickMediaType(exampleTypes.length ? exampleTypes : produces) ?? 'application/json';
    const rootName = deref<any>(doc, response.schema)?.xml?.name ?? refName(response.schema) ?? 'root';
    if (response.examples?.[ct] !== undefined) {
      return { contentType: ct, body: serializeSample(ct, response.examples[ct], rootName), source: 'example' };
    }
    if (response.schema) {
      const v = sampleFromSchema(doc, response.schema, { budget });
      if (v !== undefined) return { contentType: ct, body: serializeSample(ct, v, rootName), source: 'schema' };
    }
    // a declared schema that yields nothing is a gap; no schema at all is "no content"
    return response.schema ? { contentType: 'application/json', body: placeholder, source: 'placeholder' } : undeclared();
  }
  const content = (response.content ?? {}) as Record<string, any>;
  const ct = pickMediaType(Object.keys(content));
  if (!ct) return undeclared();
  const media = content[ct] ?? {};
  const rootName = deref<any>(doc, media.schema)?.xml?.name ?? refName(media.schema) ?? 'root';
  if (media.example !== undefined) {
    return { contentType: ct, body: serializeSample(ct, media.example, rootName), source: 'example' };
  }
  const examples = media.examples && typeof media.examples === 'object' ? Object.values(media.examples) : [];
  for (const ex of examples) {
    const resolved = deref<any>(doc, ex);
    if (resolved && resolved.value !== undefined) {
      return { contentType: ct, body: serializeSample(ct, resolved.value, rootName), source: 'example' };
    }
  }
  if (media.schema) {
    const v = sampleFromSchema(doc, media.schema, { budget });
    if (v !== undefined) return { contentType: ct, body: serializeSample(ct, v, rootName), source: 'schema' };
  }
  return { contentType: 'application/json', body: placeholder, source: 'placeholder' };
}

/** Methods whose Try it request carries no body. */
const NO_REQUEST_BODY = new Set(['GET', 'HEAD', 'DELETE', 'OPTIONS']);

/**
 * TI-1: sample request body for Try it. OpenAPI 3 `requestBody` (example,
 * then examples, then schema) or the Swagger 2 `in: body` parameter.
 */
function buildRequestSample(doc: any, swagger2: boolean, method: string, op: any, pathItem: any, budget: SampleBudget): RouteRequestSample | undefined {
  if (NO_REQUEST_BODY.has(method)) return undefined;
  if (swagger2) {
    const params = [...(pathItem?.parameters ?? []), ...(op.parameters ?? [])].map((p: unknown) => deref<any>(doc, p) ?? {});
    const bodyParam = params.find((p: any) => p.in === 'body');
    if (!bodyParam?.schema) return undefined;
    const consumes: string[] = op.consumes ?? doc.consumes ?? ['application/json'];
    const ct = pickMediaType(consumes) ?? 'application/json';
    const rootName = deref<any>(doc, bodyParam.schema)?.xml?.name ?? refName(bodyParam.schema) ?? 'root';
    const v = bodyParam['x-example'] ?? sampleFromSchema(doc, bodyParam.schema, { direction: 'request', budget });
    return v === undefined ? undefined : { contentType: ct, body: serializeSample(ct, v, rootName) };
  }
  const requestBody = deref<any>(doc, op.requestBody);
  const content = (requestBody?.content ?? {}) as Record<string, any>;
  const ct = pickMediaType(Object.keys(content));
  if (!ct) return undefined;
  const media = content[ct] ?? {};
  const rootName = deref<any>(doc, media.schema)?.xml?.name ?? refName(media.schema) ?? 'root';
  let value: unknown = media.example;
  if (value === undefined && media.examples && typeof media.examples === 'object') {
    for (const ex of Object.values(media.examples)) {
      const resolved = deref<any>(doc, ex);
      if (resolved && resolved.value !== undefined) {
        value = resolved.value;
        break;
      }
    }
  }
  if (value === undefined && media.schema) value = sampleFromSchema(doc, media.schema, { direction: 'request', budget });
  return value === undefined ? undefined : { contentType: ct, body: serializeSample(ct, value, rootName) };
}

/**
 * OI-1: one route per path + method, one response per declared status code.
 * The first 2xx (else the first declared) is the default response. Bodies
 * come from examples, then schemas; Content-Type is the response media type,
 * so bodyFormat follows it.
 *
 * Placeholder rule, for a response with no example and no schema:
 *  - no content declared on a 201, 202, 3xx or HEAD response: an empty body
 *    (counted in summary.empty), because that is what the spec describes;
 *  - anything else (200, 4xx, 5xx, default, or a declared media type with no
 *    schema): a body of `{"_mockora": "placeholder", "reason": "spec has no
 *    example or schema for <status>"}`, labelled "<status> placeholder (no
 *    schema in spec)" and listed in summary.placeholders. It can't be taken
 *    for real data, and Studio flags the route.
 *
 * B2: everything is generated and checked against IMPORT_LIMITS before the
 * caller saves anything. The generator yields between bodies so the async
 * form keeps the event loop free.
 */
function* importSteps(source: string, environment: EnvironmentDefinition): Generator<void, OpenApiImportResult> {
  const doc = parseOpenApiSource(source);
  const swagger2 = typeof doc.swagger === 'string' && doc.swagger.startsWith('2');
  const spec: OpenApiImportSummary['spec'] = swagger2
    ? 'swagger-2'
    : typeof doc.openapi === 'string' && doc.openapi.startsWith('3.1')
      ? 'openapi-3.1'
      : typeof doc.openapi === 'string' && doc.openapi.startsWith('3')
        ? 'openapi-3.0'
        : 'unknown';
  const basePath = swagger2 && typeof doc.basePath === 'string' && doc.basePath !== '/' ? doc.basePath.replace(/\/$/, '') : '';
  const paths = (doc.paths && typeof doc.paths === 'object' ? doc.paths : {}) as Record<string, Record<string, any>>;
  const routes: RouteDefinition[] = [];
  const budget = new SampleBudget();
  const bytes = new BodyBytes();
  const summary: OpenApiImportSummary = {
    spec,
    routes: 0,
    responses: 0,
    fromExample: 0,
    fromSchema: 0,
    empty: 0,
    placeholders: [],
    requestSamples: 0
  };

  for (const [pathKey, rawOps] of Object.entries(paths)) {
    const ops = deref<Record<string, any>>(doc, rawOps) ?? {};
    if (!ops || typeof ops !== 'object') continue;
    // RP-1: templates become params; literal text (custom verbs such as
    // ":disable", parens, "*") stays text and is escaped when compiled
    const rawPath = `${basePath}${pathKey}`;
    let expressPath: string;
    try {
      expressPath = fromOpenApiPath(rawPath);
    } catch (err) {
      throw new OpenApiImportError('invalid_route_path', `Path "${rawPath}": ${(err as Error).message}`, rawPath);
    }
    const pathProblem = checkRoutePath(expressPath);
    if (pathProblem) {
      throw new OpenApiImportError('invalid_route_path', `Path "${rawPath}": ${pathProblem}`, rawPath);
    }
    for (const method of methodsFromOps(ops)) {
      const op = ops[method.toLowerCase()] ?? {};
      const entries = Object.entries((op.responses && typeof op.responses === 'object' ? op.responses : {}) as Record<string, unknown>);
      const keys = entries.map(([k]) => k);
      const statuses = entries
        .map(([key, value]) => ({ key, value, status: statusOf(key, keys.some((k) => k !== 'default')) }))
        .filter((e): e is { key: string; value: unknown; status: number } => e.status !== null);
      if (!statuses.length) statuses.push({ key: '200', value: {}, status: 200 });
      const primary = statuses.find((e) => e.status >= 200 && e.status < 300) ?? statuses[0]!;
      const ordered = [primary, ...statuses.filter((e) => e !== primary)];

      const responses = [];
      for (const e of ordered) {
        yield;
        budget.reset();
        const built: Built = NO_BODY.has(e.status)
          ? { body: '', source: 'empty' }
          : buildResponse(doc, swagger2, op, e.value, emptyWhenUndeclared(e.status, method), placeholderBody(e.key), budget);
        bytes.check(`${method} ${expressPath} ${e.key}`, built.body);
        summary.responses++;
        if (built.source === 'example') summary.fromExample++;
        else if (built.source === 'schema') summary.fromSchema++;
        else if (built.source === 'empty') summary.empty++;
        else summary.placeholders.push(`${method} ${expressPath} ${e.key}`);
        const description = (deref<any>(doc, e.value) ?? {}).description;
        const label =
          built.source === 'placeholder'
            ? `${e.status} placeholder (no schema in spec)`
            : `${e.status}${typeof description === 'string' && description ? ` ${description}`.slice(0, 60) : ''}`;
        responses.push(
          createDefaultResponse({
            label,
            statusCode: e.status,
            isDefault: e === primary,
            headers: built.contentType ? [{ key: 'Content-Type', value: built.contentType }] : [],
            body: built.body
          })
        );
      }

      yield;
      budget.reset();
      const requestSample = buildRequestSample(doc, swagger2, method, op, ops, budget);
      if (requestSample) {
        bytes.check(`${method} ${expressPath} request sample`, requestSample.body);
        summary.requestSamples++;
      }
      routes.push(
        createDefaultRoute({
          method,
          path: expressPath,
          documentation: typeof (op.summary ?? op.operationId) === 'string' ? (op.summary ?? op.operationId) : '',
          responses,
          ...(requestSample ? { requestSample } : {})
        })
      );
      summary.routes++;
    }
  }

  return {
    environment: {
      ...environment,
      routes: [...environment.routes, ...routes],
      updatedAt: new Date().toISOString()
    },
    routes,
    summary
  };
}

/** Synchronous import (CLI, tests). Throws OpenApiImportError. */
export function importOpenApiWithSummary(source: string, environment: EnvironmentDefinition): OpenApiImportResult {
  const steps = importSteps(source, environment);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/**
 * The server's import: same result, but yields to the event loop between
 * bodies so health checks and traffic stay responsive (B2).
 */
export async function importOpenApiAsync(source: string, environment: EnvironmentDefinition): Promise<OpenApiImportResult> {
  const steps = importSteps(source, environment);
  let n = 0;
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
    if (++n % 4 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * U1: the identity a re-import matches on: method plus the path as the mock
 * server matches it (case-insensitive, trailing slash ignored, any
 * parameter name).
 */
export function routeMatchKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${routePathShape(path)}`;
}

export interface ImportMergeResult {
  routes: RouteDefinition[];
  /** "METHOD /path" of imported routes that were new. */
  added: string[];
  /** Already there and left alone (the default). */
  skipped: string[];
  /** Already there and refreshed from the spec (replace: true). */
  replaced: string[];
}

/** A response the user made or extended: kept on replace. */
function userResponse(r: RouteResponse): boolean {
  return (r.rules?.length ?? 0) > 0 || r.mode === 'script' || r.mode === 'forward-mutate' || Boolean(r.script?.source?.trim());
}

/**
 * U1: put imported routes into an environment. A route with the same
 * method and path (routeMatchKey) is skipped by default, so importing the
 * same spec twice changes nothing. With replace, its generated responses and
 * request sample are refreshed; the route id, folder, the user's own
 * responses (rules or scripts) and other settings stay.
 */
export function mergeImportedRoutes(existing: RouteDefinition[], imported: RouteDefinition[], replace = false): ImportMergeResult {
  const byKey = new Map<string, RouteDefinition>();
  for (const r of existing) {
    const k = routeMatchKey(r.method, r.path);
    if (!byKey.has(k)) byKey.set(k, r);
  }
  const added: string[] = [];
  const skipped: string[] = [];
  const replaced: string[] = [];
  const replacements = new Map<string, RouteDefinition>();
  const fresh: RouteDefinition[] = [];
  const seen = new Set<string>();
  for (const route of imported) {
    const k = routeMatchKey(route.method, route.path);
    const label = `${route.method} ${route.path}`;
    if (seen.has(k)) {
      skipped.push(label);
      continue;
    }
    seen.add(k);
    const current = byKey.get(k);
    if (!current) {
      fresh.push(route);
      added.push(label);
      continue;
    }
    if (!replace) {
      skipped.push(label);
      continue;
    }
    const kept = current.responses.filter(userResponse).map((r) => ({ ...r, isDefault: false }));
    const next: RouteDefinition = {
      ...current,
      documentation: route.documentation || current.documentation,
      responses: [...route.responses, ...kept],
      ...(route.requestSample ? { requestSample: route.requestSample } : {})
    };
    if (!route.requestSample) delete (next as Partial<RouteDefinition>).requestSample;
    replacements.set(current.id, next);
    replaced.push(label);
  }
  return {
    routes: [...existing.map((r) => replacements.get(r.id) ?? r), ...fresh],
    added,
    skipped,
    replaced
  };
}

export function importOpenApi(
  source: string,
  environment: EnvironmentDefinition
): EnvironmentDefinition {
  return importOpenApiWithSummary(source, environment).environment;
}

export function exportOpenApi(environment: EnvironmentDefinition): string {
  const paths: Record<string, any> = {};
  for (const route of environment.routes.filter((r) => r.type !== 'ws')) {
    const pathKey = toOpenApiPath(route.path);
    paths[pathKey] ??= {};
    const response = route.responses.find((r) => r.isDefault) ?? route.responses[0];
    let example: unknown = {};
    try {
      example = JSON.parse(response?.body ?? '{}');
    } catch {
      example = response?.body ?? '';
    }
    paths[pathKey][route.method.toLowerCase()] = {
      summary: route.documentation || `${route.method} ${route.path}`,
      responses: {
        [String(response?.statusCode ?? 200)]: {
          description: response?.label ?? 'OK',
          content: {
            'application/json': { example }
          }
        }
      }
    };
  }

  return YAML.stringify({
    openapi: '3.0.3',
    info: {
      title: environment.name,
      version: '1.0.0'
    },
    paths
  });
}

export function routeFromLog(log: {
  method: string;
  path: string;
  statusCode: number;
  responseBody?: unknown;
  responseHeaders?: Record<string, any>;
}): RouteDefinition {
  const pathOnly = log.path.split('?')[0] || '/';
  const headers = Object.entries(log.responseHeaders ?? {})
    .filter(([k]) => k.toLowerCase() !== 'content-length')
    .map(([key, value]) => ({
      key,
      value: Array.isArray(value) ? value.join(',') : String(value ?? '')
    }));
  if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
    headers.push({ key: 'Content-Type', value: 'application/json' });
  }

  return createDefaultRoute({
    method: (log.method.toUpperCase() as HttpMethod) || 'GET',
    path: pathOnly,
    documentation: `Auto-mocked from log`,
    responses: [
      createDefaultResponse({
        label: 'From log',
        statusCode: log.statusCode || 200,
        headers,
        body:
          typeof log.responseBody === 'string'
            ? log.responseBody
            : JSON.stringify(log.responseBody ?? {}, null, 2)
      })
    ]
  });
}
