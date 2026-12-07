/**
 * DE-1: shape checks for create and update bodies. Each answers the first
 * problem as a 400 validation_failed naming the field (dotted path for nested
 * values, e.g. `routes[2].responses[0].statusCode`). Only fields that are
 * present are checked on updates; the store normalizes the rest.
 */
import { validationError, type HttpError } from './http-errors.js';

type Obj = Record<string, unknown>;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'WS']);
const ROUTE_TYPES = new Set(['http', 'ws', 'crud']);

const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function str(o: Obj, key: string, field: string, opts: { max: number; required?: boolean; nonEmpty?: boolean }): HttpError | null {
  const v = o[key];
  if (v === undefined) return opts.required ? validationError(field, `${field} is required`) : null;
  if (typeof v !== 'string') return validationError(field, `${field} must be text`);
  if ((opts.required || opts.nonEmpty) && !v.trim()) return validationError(field, `${field} cannot be empty`);
  if (v.length > opts.max) return validationError(field, `${field} must be at most ${opts.max} characters`);
  return null;
}

function int(o: Obj, key: string, field: string, min: number, max: number): HttpError | null {
  const v = o[key];
  if (v === undefined) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    return validationError(field, `${field} must be a whole number from ${min} to ${max}`);
  }
  return null;
}

function num(o: Obj, key: string, field: string, min: number, max: number): HttpError | null {
  const v = o[key];
  if (v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    return validationError(field, `${field} must be a number from ${min} to ${max}`);
  }
  return null;
}

function bool(o: Obj, key: string, field: string): HttpError | null {
  const v = o[key];
  return v === undefined || typeof v === 'boolean' ? null : validationError(field, `${field} must be true or false`);
}

function arr(o: Obj, key: string, field: string, max: number): unknown[] | HttpError | null {
  const v = o[key];
  if (v === undefined) return null;
  if (!Array.isArray(v)) return validationError(field, `${field} must be a list`);
  if (v.length > max) return validationError(field, `${field} can have at most ${max} items`);
  return v;
}

const first = (...checks: (HttpError | null)[]) => checks.find((c) => c) ?? null;

/** A response object (route response). */
export function checkResponse(r: unknown, at: string): HttpError | null {
  if (!isObj(r)) return validationError(at, `${at} must be an object`);
  return first(
    str(r, 'id', `${at}.id`, { max: 128, nonEmpty: true }),
    int(r, 'statusCode', `${at}.statusCode`, 100, 599),
    str(r, 'label', `${at}.label`, { max: 200 }),
    str(r, 'body', `${at}.body`, { max: 5 * 1024 * 1024 }),
    num(r, 'latencyMs', `${at}.latencyMs`, 0, 300_000),
    bool(r, 'isDefault', `${at}.isDefault`)
    // headers: a list, or legacy free text that the store migrates (HT-1)
  );
}

/** A route object; `at` prefixes field names. */
export function checkRoute(r: unknown, at = ''): HttpError | null {
  const f = (k: string) => (at ? `${at}.${k}` : k);
  if (!isObj(r)) return validationError(at || 'body', `${at || 'The route'} must be an object`);
  const method = r.method;
  if (method !== undefined && (typeof method !== 'string' || !METHODS.has(method.toUpperCase()))) {
    return validationError(f('method'), `${f('method')} must be one of ${[...METHODS].join(', ')}`);
  }
  if (r.type !== undefined && (typeof r.type !== 'string' || !ROUTE_TYPES.has(r.type))) {
    return validationError(f('type'), `${f('type')} must be http, ws or crud`);
  }
  const responses = arr(r, 'responses', f('responses'), 200);
  if (responses && !Array.isArray(responses)) return responses;
  if (Array.isArray(responses)) {
    for (let i = 0; i < responses.length; i++) {
      const p = checkResponse(responses[i], `${f('responses')}[${i}]`);
      if (p) return p;
    }
  }
  return first(
    str(r, 'id', f('id'), { max: 128, nonEmpty: true }),
    str(r, 'path', f('path'), { max: 2048 }),
    str(r, 'documentation', f('documentation'), { max: 20_000 }),
    bool(r, 'enabled', f('enabled')),
    r.folderId !== undefined && r.folderId !== null && typeof r.folderId !== 'string' ? validationError(f('folderId'), `${f('folderId')} must be text or null`) : null
  );
}

/** An environment create or update body. */
export function checkEnvironment(b: unknown): HttpError | null {
  if (!isObj(b)) return validationError('body', 'The body must be a JSON object');
  const folders = arr(b, 'folders', 'folders', 1000);
  if (folders && !Array.isArray(folders)) return folders;
  if (Array.isArray(folders)) {
    const ids = new Set<string>();
    for (let i = 0; i < folders.length; i++) {
      const fo = folders[i];
      if (!isObj(fo)) return validationError(`folders[${i}]`, `folders[${i}] must be an object`);
      const p = first(str(fo, 'id', `folders[${i}].id`, { max: 128, required: true }), str(fo, 'name', `folders[${i}].name`, { max: 120, required: true }));
      if (p) return p;
      if (ids.has(fo.id as string)) return validationError(`folders[${i}].id`, `Two folders share the id "${fo.id as string}"`);
      ids.add(fo.id as string);
    }
  }
  const routes = arr(b, 'routes', 'routes', 5000);
  if (routes && !Array.isArray(routes)) return routes;
  if (Array.isArray(routes)) {
    const ids = new Set<string>();
    for (let i = 0; i < routes.length; i++) {
      const p = checkRoute(routes[i], `routes[${i}]`);
      if (p) return p;
      const id = (routes[i] as Obj).id;
      if (typeof id === 'string') {
        if (ids.has(id)) return validationError(`routes[${i}].id`, `Two routes share the id "${id}"`);
        ids.add(id);
      }
    }
  }
  return first(
    str(b, 'name', 'name', { max: 120, nonEmpty: true }),
    int(b, 'port', 'port', 1, 65535),
    str(b, 'hostname', 'hostname', { max: 253 }),
    str(b, 'endpointPrefix', 'endpointPrefix', { max: 512 }),
    int(b, 'latencyMs', 'latencyMs', 0, 300_000),
    int(b, 'sortOrder', 'sortOrder', -1_000_000, 1_000_000),
    bool(b, 'cors', 'cors'),
    b.workspaceId !== undefined && b.workspaceId !== null && typeof b.workspaceId !== 'string' ? validationError('workspaceId', 'workspaceId must be text') : null
  );
}
