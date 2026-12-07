/**
 * OI-1: sample response bodies for OpenAPI 3.0 / 3.1 and Swagger 2 imports.
 * Examples win; otherwise a value is built from the schema ($ref, allOf,
 * oneOf/anyOf, enum, const, default, format, nullable), with a depth cap and
 * cycle guard so recursive schemas terminate.
 *
 * Scalar values are realistic and deterministic (no randomness). Order of
 * preference: example, default, enum, const; then `format` (email, uuid,
 * date-time, ...); then the property name (id, name, email, url, created_on,
 * *_at, slug, message, count, page, ...); then a neutral fallback.
 */
import YAML from 'yaml';

type Schema = Record<string, any>;

export const SAMPLE_MAX_DEPTH = 8;

/**
 * B2: the import budget. A spec that needs more than this is refused with
 * import_too_large before anything is saved; parse failures are invalid_spec.
 */
export const IMPORT_LIMITS = {
  /** Raw spec size. */
  sourceBytes: 5 * 1024 * 1024,
  /** Schema nodes visited (refs followed included) for one generated body. */
  sampleNodes: 20_000,
  /** Schema nodes visited across one whole import. */
  importNodes: 1_000_000,
  /** Generated strings (minLength is capped here). */
  stringBytes: 1024,
  /** Generated arrays (minItems is capped here). */
  arrayItems: 3,
  /** One response or request body. */
  bodyBytes: 256 * 1024,
  /** All bodies of one import. */
  totalBytes: 20 * 1024 * 1024,
  /** YAML aliases (billion laughs). */
  yamlAliases: 100
} as const;

export type OpenApiImportErrorCode = 'invalid_spec' | 'import_too_large' | 'invalid_route_path';

export class OpenApiImportError extends Error {
  constructor(
    readonly code: OpenApiImportErrorCode,
    message: string,
    /** RP-1: the spec path that could not become a route. */
    readonly path?: string
  ) {
    super(message);
    this.name = 'OpenApiImportError';
  }
}

/** Counts schema nodes for one body and for the whole import. */
export class SampleBudget {
  private body = 0;
  private total = 0;
  constructor(
    private readonly perBody: number = IMPORT_LIMITS.sampleNodes,
    private readonly perImport: number = IMPORT_LIMITS.importNodes
  ) {}
  /** Start counting a new body. */
  reset() {
    this.body = 0;
  }
  tick(where: string) {
    this.body++;
    this.total++;
    if (this.body > this.perBody) {
      throw new OpenApiImportError('import_too_large', `${where}: the schema needs more than ${this.perBody} nodes for one body`);
    }
    if (this.total > this.perImport) {
      throw new OpenApiImportError('import_too_large', `the spec needs more than ${this.perImport} schema nodes in total`);
    }
  }
}

/** L2: integers past 2^53 keep their exact text (JSON.rawJSON where available). */
const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => object }).rawJSON;
const isRawJSON = (JSON as unknown as { isRawJSON?: (v: unknown) => boolean }).isRawJSON;
export function isRawNumber(v: unknown): v is { rawJSON: string } {
  return Boolean(v && typeof v === 'object' && isRawJSON?.(v));
}
export function exactInteger(text: string): unknown {
  return rawJSON ? rawJSON(text) : Number(text);
}

const STRING_FORMATS: Record<string, string> = {
  'date-time': '2024-01-01T00:00:00Z',
  date: '2024-01-01',
  time: '00:00:00',
  email: 'user@example.com',
  uuid: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
  uri: 'https://example.com',
  url: 'https://example.com',
  hostname: 'example.com',
  ipv4: '192.0.2.1',
  ipv6: '2001:db8::1',
  byte: 'ZXhhbXBsZQ==',
  binary: ''
};

/** `owner_id`, `ownerId`, `Owner-Id` -> `owner_id`. */
function snake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

/** `emails` -> `email`, `entries` -> `entry`; used for array item names. */
function singular(name: string): string {
  if (/ies$/.test(name)) return `${name.slice(0, -3)}y`;
  if (/(ss|us|is)$/.test(name)) return name;
  return name.endsWith('s') ? name.slice(0, -1) : name;
}

/** Stable pseudo UUID for a field name, so ids differ per field but never per run. */
function uuidFor(name: string): string {
  let h = 2166136261;
  let hex = '';
  for (let i = 0; hex.length < 32; i++) {
    h ^= name.charCodeAt(i % Math.max(1, name.length)) + i;
    h = Math.imul(h, 16777619) >>> 0;
    hex += h.toString(16).padStart(8, '0');
  }
  const x = hex.slice(0, 32).split('');
  x[12] = '4';
  x[16] = '89ab'[parseInt(x[16]!, 16) % 4]!;
  const j = x.join('');
  return `${j.slice(0, 8)}-${j.slice(8, 12)}-${j.slice(12, 16)}-${j.slice(16, 20)}-${j.slice(20)}`;
}

const SAMPLE_DATE_TIME = '2024-01-01T00:00:00Z';
const SAMPLE_EPOCH = 1704067200;

/** Exact (snake_case) property names, strings. */
const NAMED_STRINGS: Record<string, string> = {
  name: 'Example name',
  first_name: 'Ada',
  last_name: 'Lovelace',
  display_name: 'Ada Lovelace',
  username: 'ada',
  login: 'ada',
  nickname: 'ada',
  title: 'Example title',
  description: 'Example description',
  summary: 'Example summary',
  text: 'Example text',
  body: 'Example body',
  content: 'Example content',
  message: 'Example message',
  detail: 'Example detail',
  details: 'Example details',
  error: 'Example error',
  reason: 'Example reason',
  type: 'standard',
  kind: 'standard',
  status: 'active',
  state: 'active',
  role: 'member',
  slug: 'example-slug',
  key: 'EXAMPLE',
  code: 'example_code',
  label: 'Example label',
  email: 'user@example.com',
  phone: '+15555550100',
  mobile: '+15555550100',
  url: 'https://example.com',
  uri: 'https://example.com',
  href: 'https://example.com',
  link: 'https://example.com',
  website: 'https://example.com',
  homepage: 'https://example.com',
  avatar: 'https://example.com/avatar.png',
  image: 'https://example.com/image.png',
  logo: 'https://example.com/logo.png',
  icon: 'https://example.com/icon.png',
  host: 'example.com',
  hostname: 'example.com',
  domain: 'example.com',
  ip: '192.0.2.1',
  ip_address: '192.0.2.1',
  country: 'US',
  currency: 'USD',
  language: 'en',
  locale: 'en-US',
  timezone: 'UTC',
  color: '#3366ff',
  version: '1.0.0',
  path: '/example/path',
  branch: 'main',
  date: '2024-01-01',
  time: '00:00:00',
  timestamp: SAMPLE_DATE_TIME,
  datetime: SAMPLE_DATE_TIME
};

/** Realistic string for a property name, or undefined when the name says nothing. */
function stringForName(raw: string): string | undefined {
  const name = snake(raw);
  if (!name) return undefined;
  if (name === 'id' || name === 'uuid' || name === 'guid' || /_(id|uuid|guid)$/.test(name)) return uuidFor(name);
  if (/(^|_)(created|updated|modified|deleted|published|expires|completed|started|ended|sent|received|last_seen)_?(on|at)$/.test(name) || /_at$/.test(name)) {
    return SAMPLE_DATE_TIME;
  }
  const exact = NAMED_STRINGS[name];
  if (exact) return exact;
  if (/_(date)$/.test(name)) return '2024-01-01';
  if (/_(url|uri|link|href)$/.test(name)) return `https://example.com/${name.replace(/_(url|uri|link|href)$/, '').replace(/_/g, '-')}`;
  if (/_email$/.test(name)) return 'user@example.com';
  if (/_(name)$/.test(name)) return 'Example name';
  if (/_(type|kind)$/.test(name)) return 'standard';
  if (/_(status|state)$/.test(name)) return 'active';
  if (/_(message|detail)$/.test(name)) return name.endsWith('detail') ? 'Example detail' : 'Example message';
  return undefined;
}

/** The value of a discriminator property: its mapping key for this schema, else the schema's own name. */
function discriminatorValue(schema: Schema, key: string, refName: string | undefined): string | undefined {
  const d = schema.discriminator;
  // OpenAPI 3: { propertyName, mapping }; Swagger 2: the property name itself
  const property = typeof d === 'string' ? d : d && typeof d === 'object' ? d.propertyName : undefined;
  if (property !== key || !refName) return undefined;
  const mapping = d && typeof d === 'object' && d.mapping && typeof d.mapping === 'object' ? (d.mapping as Record<string, unknown>) : {};
  const hit = Object.entries(mapping).find(([, target]) => typeof target === 'string' && (target === refName || target.endsWith(`/${refName}`)));
  return hit ? hit[0] : refName;
}

/** Neutral text when nothing else applies: "Example foo bar" for foo_bar, "example" without a name. */
function fallbackString(raw: string | undefined): string {
  const words = raw ? snake(raw).replace(/_/g, ' ') : '';
  return words ? `Example ${words}` : 'example';
}

/** Realistic number for a property name; the caller checks it against the schema's bounds. */
function numberForName(raw: string, integer: boolean): number | undefined {
  const name = snake(raw);
  if (name === 'id' || /_id$/.test(name) || name === 'page' || name === 'page_number') return 1;
  if (/^(page_size|per_page|limit|page_length|pagelen)$/.test(name)) return 10;
  if (/^(count|total|size|length|num|number|quantity|total_count|total_items|total_results)$/.test(name) || /_(count|total|size)$/.test(name)) return 3;
  if (/(^|_)(created|updated|modified|expires|deleted)_?(on|at)$/.test(name) || /_at$/.test(name) || name === 'timestamp') return SAMPLE_EPOCH;
  if (!integer && /^(price|amount|balance|cost)$/.test(name)) return 9.99;
  return undefined;
}

function withinBounds(v: number, schema: Schema): boolean {
  const min = typeof schema.minimum === 'number' ? schema.minimum : undefined;
  const max = typeof schema.maximum === 'number' ? schema.maximum : undefined;
  const exMin = typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : undefined;
  const exMax = typeof schema.exclusiveMaximum === 'number' ? schema.exclusiveMaximum : undefined;
  return (min === undefined || v >= min) && (max === undefined || v <= max) && (exMin === undefined || v > exMin) && (exMax === undefined || v < exMax);
}

/** minLength / maxLength / the string cap applied to generated text. */
function fitString(text: string, schema: Schema): string {
  const minLength = typeof schema.minLength === 'number' ? Math.min(schema.minLength, IMPORT_LIMITS.stringBytes) : 0;
  const maxLength = typeof schema.maxLength === 'number' ? Math.min(schema.maxLength, IMPORT_LIMITS.stringBytes) : IMPORT_LIMITS.stringBytes;
  return text.padEnd(minLength, 'x').slice(0, Math.max(minLength, maxLength));
}

/** Resolve a local JSON pointer ("#/components/schemas/Pet"). */
export function resolvePointer(doc: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let cur: any = doc;
  for (const raw of ref.slice(2).split('/')) {
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Follow $ref chains (bounded), returning the target and the last ref name. */
export function deref<T = any>(doc: unknown, node: any, max = 20, budget?: SampleBudget): T | undefined {
  let cur = node;
  for (let i = 0; i < max && cur && typeof cur === 'object' && typeof cur.$ref === 'string'; i++) {
    budget?.tick(cur.$ref);
    cur = resolvePointer(doc, cur.$ref);
  }
  return cur as T | undefined;
}

function firstType(schema: Schema): string | undefined {
  const t = schema.type;
  if (Array.isArray(t)) return t.find((x) => x !== 'null') ?? (t.includes('null') ? 'null' : undefined);
  if (typeof t === 'string') return t;
  if (schema.properties || schema.additionalProperties) return 'object';
  if (schema.items) return 'array';
  return undefined;
}

/** allOf: merge member schemas (properties, required, type) into one. */
function mergeAllOf(doc: unknown, schema: Schema, seen: Set<string>, budget: SampleBudget, depth = 0): Schema {
  const out: Schema = { ...schema };
  delete out.allOf;
  const props: Record<string, unknown> = { ...(schema.properties ?? {}) };
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  for (const part of schema.allOf as unknown[]) {
    const ref = (part as Schema)?.$ref;
    if (typeof ref === 'string' && seen.has(ref)) continue;
    budget.tick('allOf');
    let s = deref<Schema>(doc, part, 20, budget) ?? {};
    if (Array.isArray(s.allOf) && depth < SAMPLE_MAX_DEPTH) {
      s = mergeAllOf(doc, s, typeof ref === 'string' ? new Set([...seen, ref]) : seen, budget, depth + 1);
    }
    Object.assign(props, s.properties ?? {});
    for (const r of Array.isArray(s.required) ? s.required : []) required.add(r);
    for (const k of ['type', 'example', 'default', 'additionalProperties', 'items', 'enum', 'format', 'xml', 'discriminator']) {
      if (out[k] === undefined && s[k] !== undefined) out[k] = s[k];
    }
  }
  if (Object.keys(props).length) out.properties = props;
  if (required.size) out.required = [...required];
  return out;
}

/** Which side a sample is for: responses hide writeOnly, requests hide readOnly (L3). */
export type SampleDirection = 'response' | 'request';

export interface SampleOptions {
  direction?: SampleDirection;
  budget?: SampleBudget;
}

export function sampleFromSchema(doc: unknown, input: unknown, opts: SampleOptions = {}): unknown {
  return sampleNode(doc, input, 0, new Set(), opts.direction ?? 'response', opts.budget ?? new SampleBudget(), undefined);
}

function sampleNode(
  doc: unknown,
  input: unknown,
  depth: number,
  seen: Set<string>,
  direction: SampleDirection,
  budget: SampleBudget,
  /** The property (or array parent) this schema sits under; drives realistic values. */
  name: string | undefined,
  /** The name of the schema this node was reached through ($ref), for discriminators. */
  refName?: string
): unknown {
  if (!input || typeof input !== 'object' || isRawNumber(input)) return undefined;
  budget.tick('schema');
  let schema = input as Schema;
  if (typeof schema.$ref === 'string') {
    if (seen.has(schema.$ref)) return undefined; // cycle
    const target = resolvePointer(doc, schema.$ref);
    return sampleNode(doc, target, depth, new Set([...seen, schema.$ref]), direction, budget, name, schema.$ref.split('/').pop());
  }
  if (depth > SAMPLE_MAX_DEPTH) return undefined;
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (schema.const !== undefined) return schema.const;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return schema.enum.find((v: unknown) => v !== null) ?? schema.enum[0];
  }
  if (Array.isArray(schema.allOf)) schema = mergeAllOf(doc, schema, seen, budget);
  const choice = (Array.isArray(schema.oneOf) && schema.oneOf) || (Array.isArray(schema.anyOf) && schema.anyOf);
  if (choice && choice.length) {
    const pick = choice.find((c: Schema) => deref<Schema>(doc, c, 20, budget)?.type !== 'null') ?? choice[0];
    return sampleNode(doc, pick, depth + 1, seen, direction, budget, name);
  }

  switch (firstType(schema)) {
    case 'null':
      return null;
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [key, prop] of Object.entries((schema.properties ?? {}) as Record<string, Schema>)) {
        const resolved = deref<Schema>(doc, prop, 20, budget) ?? {};
        if (direction === 'response' ? resolved.writeOnly : resolved.readOnly) continue;
        // a discriminator property says which schema this is: its mapping key, else the schema's name
        const discriminated = discriminatorValue(schema, key, refName);
        // a "type" next to an "error" property is the error envelope's discriminator
        const v =
          discriminated !== undefined && resolved.enum === undefined && resolved.example === undefined && resolved.default === undefined
            ? discriminated
            : key === 'type' && 'error' in (schema.properties ?? {}) && firstType(resolved) === 'string' && resolved.enum === undefined && resolved.example === undefined && resolved.default === undefined
            ? 'error'
            : sampleNode(doc, prop, depth + 1, seen, direction, budget, key);
        if (v !== undefined) out[key] = v;
      }
      const extra = schema.additionalProperties;
      if (!Object.keys(out).length && extra && typeof extra === 'object') {
        const v = sampleNode(doc, extra, depth + 1, seen, direction, budget, undefined);
        if (v !== undefined) out.key = v;
      }
      return out;
    }
    case 'array': {
      const item = sampleNode(doc, schema.items, depth + 1, seen, direction, budget, name ? singular(snake(name)) : undefined);
      if (item === undefined) return [];
      const max = typeof schema.maxItems === 'number' ? schema.maxItems : IMPORT_LIMITS.arrayItems;
      const min = typeof schema.minItems === 'number' ? schema.minItems : 1;
      const n = Math.max(0, Math.min(IMPORT_LIMITS.arrayItems, max, Math.max(1, min)));
      return Array.from({ length: n }, () => item);
    }
    case 'integer':
    case 'number': {
      const min = typeof schema.minimum === 'number' ? schema.minimum : undefined;
      const exMin = typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum + 1 : undefined;
      const named = name ? numberForName(name, firstType(schema) === 'integer') : undefined;
      if (named !== undefined) {
        const capped = typeof schema.maximum === 'number' ? Math.min(named, schema.maximum) : named;
        if (withinBounds(capped, schema)) return capped;
      }
      const base = exMin ?? min ?? 0;
      return typeof schema.maximum === 'number' && base > schema.maximum ? schema.maximum : base;
    }
    case 'boolean':
      return true;
    case 'string': {
      const f = typeof schema.format === 'string' ? STRING_FORMATS[schema.format] : undefined;
      if (f !== undefined) return f;
      return fitString((name ? stringForName(name) : undefined) ?? fallbackString(name), schema);
    }
    default:
      return schema.nullable ? null : undefined;
  }
}

function xmlEscape(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toXml(name: string, value: unknown, indent = ''): string {
  const tag = name.replace(/[^A-Za-z0-9_.-]/g, '_') || 'item';
  if (Array.isArray(value)) return value.map((v) => toXml(tag, v, indent)).join('\n');
  if (isRawNumber(value)) return `${indent}<${tag}>${value.rawJSON}</${tag}>`;
  if (value && typeof value === 'object') {
    const inner = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => toXml(k, v, indent + '  '))
      .join('\n');
    return inner ? `${indent}<${tag}>\n${inner}\n${indent}</${tag}>` : `${indent}<${tag}/>`;
  }
  return `${indent}<${tag}>${xmlEscape(value == null ? '' : String(value))}</${tag}>`;
}

/** Serialize a sample for a media type; strings are used as-is for text types. */
export function serializeSample(mediaType: string, value: unknown, rootName = 'root'): string {
  const media = mediaType.split(';')[0]!.trim().toLowerCase();
  if (media === 'application/json' || media.endsWith('+json') || media === 'text/json') {
    return JSON.stringify(value, null, 2);
  }
  if (typeof value === 'string') return value;
  if (media.includes('xml')) return `<?xml version="1.0" encoding="UTF-8"?>\n${toXml(rootName, value)}`;
  if (media.includes('yaml')) return YAML.stringify(value, (_k, v) => (isRawNumber(v) ? BigInt(v.rawJSON) : v));
  return JSON.stringify(value, null, 2);
}
