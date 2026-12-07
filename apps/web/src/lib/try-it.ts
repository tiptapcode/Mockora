/**
 * TI-1: the Try it request draft. The body comes from the route's own
 * request sample (stored by the OpenAPI import), never a fixed example.
 */
import { useState } from 'react';
import { inferBodyFormat, parseRoutePath, type RouteRequestSample } from '@mockora/shared';
import { monacoLanguageFor, type EditorLanguage } from './body-format';

/** Methods Try it sends without a body (DELETE may still get one typed in). */
export const NO_BODY_METHODS = new Set(['GET', 'HEAD', 'DELETE', 'WS']);
/** Methods whose body editor is hidden. */
export const HIDDEN_BODY_METHODS = new Set(['GET', 'HEAD', 'WS']);

export const DEFAULT_REQUEST_CONTENT_TYPE = 'application/json';

export interface TryItDraft {
  body: string;
  contentType: string;
}

export function initialTryItDraft(method: string, sample?: RouteRequestSample | null): TryItDraft {
  const m = method.toUpperCase();
  const contentType = sample?.contentType?.trim() || DEFAULT_REQUEST_CONTENT_TYPE;
  if (!sample || NO_BODY_METHODS.has(m)) return { body: '', contentType };
  return { body: sample.body, contentType };
}

/** Whether a request with this method and body should carry the body. */
export function sendsBody(method: string, body: string) {
  return !['GET', 'HEAD', 'WS'].includes(method.toUpperCase()) && body.trim() !== '';
}

/** Request headers for a draft: Content-Type only when a body is sent. */
export function tryItHeaders(method: string, draft: TryItDraft): Record<string, string> {
  return sendsBody(method, draft.body)
    ? { 'Content-Type': draft.contentType.trim() || DEFAULT_REQUEST_CONTENT_TYPE }
    : {};
}

export function editorLanguageForContentType(contentType: string): EditorLanguage {
  const format = inferBodyFormat(contentType);
  return format === 'raw' ? 'plaintext' : monacoLanguageFor(format);
}

/**
 * Draft state keyed by route: a new route resets to its own sample; edits
 * for the same route are kept across re-renders and prop changes.
 */
export function useTryItDraft(routeKey: string, method: string, sample?: RouteRequestSample | null) {
  const [state, setState] = useState(() => ({ key: routeKey, ...initialTryItDraft(method, sample) }));
  let current = state;
  if (state.key !== routeKey) {
    current = { key: routeKey, ...initialTryItDraft(method, sample) };
    setState(current);
  }
  return {
    body: current.body,
    contentType: current.contentType,
    setBody: (body: string) => setState((s) => ({ ...s, body })),
    setContentType: (contentType: string) => setState((s) => ({ ...s, contentType }))
  };
}

/* ---- Path parameters ------------------------------------------------------
 * A stored path may hold `:name`, `{name}` (also the custom verb form
 * `/keys/{keyPairId}:disable`, where `:disable` stays text) and wildcards.
 * Try it fills them in from the sample or from what the user types, and never
 * puts the literal `{name}` or `:name` on a URL it sends.
 */
export interface PathParam {
  name: string;
  optional: boolean;
  wildcard: boolean;
}

/** The parameters of a route path, in order, once each. Unparseable paths have none. */
export function pathParams(path: string): PathParam[] {
  try {
    const seen = new Set<string>();
    const out: PathParam[] = [];
    for (const t of parseRoutePath(path)) {
      if (t.type === 'text' || seen.has(t.name)) continue;
      seen.add(t.name);
      out.push({ name: t.name, optional: t.type === 'param' && t.optional === true, wildcard: t.type === 'wildcard' });
    }
    return out;
  } catch {
    return [];
  }
}

const norm = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Values for path params that the sample's JSON body names (top level, matched
 * ignoring case, `_` and `-`): `keyPairId` finds `key_pair_id` too.
 */
export function sampleParamValues(params: PathParam[], sample?: RouteRequestSample | null): Record<string, string> {
  if (!sample || !params.length) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(sample.body);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const byKey = new Map<string, unknown>();
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) byKey.set(norm(k), v);
  const out: Record<string, string> = {};
  for (const p of params) {
    const v = byKey.get(norm(p.name));
    if ((typeof v === 'string' && v.trim()) || typeof v === 'number' || typeof v === 'boolean') out[p.name] = String(v);
  }
  return out;
}

export interface FilledPath {
  /** The path with every value in place; a missing one shows as `<name>` (display only). */
  path: string;
  /** Required parameters with no value: Try it does not send until this is empty. */
  missing: string[];
}

export function fillTryItPath(path: string, values: Record<string, string>): FilledPath {
  let tokens: ReturnType<typeof parseRoutePath>;
  try {
    tokens = parseRoutePath(path);
  } catch {
    return { path, missing: [] };
  }
  const missing: string[] = [];
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === 'text') {
      const next = tokens[i + 1];
      const dropsSlash = next?.type === 'param' && next.optional && !(values[next.name] ?? '').trim() && t.value.endsWith('/');
      out += dropsSlash ? t.value.slice(0, -1) : t.value;
      continue;
    }
    const raw = (values[t.name] ?? '').trim();
    if (!raw) {
      if (t.type === 'param' && t.optional) continue;
      if (!missing.includes(t.name)) missing.push(t.name);
      out += `<${t.name}>`;
      continue;
    }
    out +=
      t.type === 'wildcard'
        ? raw.split('/').filter(Boolean).map(encodeURIComponent).join('/')
        : encodeURIComponent(raw);
  }
  return { path: out || '/', missing };
}

/**
 * Path parameter values keyed by route: a new route starts from its sample,
 * edits for the same route survive re-renders.
 */
export function usePathParams(routeKey: string, path: string, sample?: RouteRequestSample | null) {
  const params = pathParams(path);
  const [state, setState] = useState(() => ({ key: routeKey, values: sampleParamValues(params, sample) }));
  let current = state;
  if (state.key !== routeKey) {
    current = { key: routeKey, values: sampleParamValues(params, sample) };
    setState(current);
  }
  return {
    params,
    values: current.values,
    setValue: (name: string, value: string) => setState((s) => ({ ...s, values: { ...s.values, [name]: value } })),
    filled: fillTryItPath(path, current.values)
  };
}
