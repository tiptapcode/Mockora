import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';

export type BucketStore = Map<string, unknown>;

export type CrudRequest = {
  method: string;
  id?: string;
  body?: unknown;
};

export type CrudResult = { statusCode: number; body: unknown };

function asArray(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

export function parseBucket(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

/**
 * Pure CRUD against a BucketStore. Shared by the Express wrapper and the
 * SharedBucketStore implementations (memory + Redis Lua mirror).
 */
export function applyCrud(store: BucketStore, bucketId: string, req: CrudRequest): CrudResult {
  const current = store.get(bucketId) ?? [];
  const items = asArray(current);
  const idParam = req.id;

  if (req.method === 'GET' && !idParam) {
    return { statusCode: 200, body: items };
  }

  if (req.method === 'GET' && idParam) {
    const found = items.find((i) => String(i?.id) === String(idParam));
    if (!found) return { statusCode: 404, body: { error: 'Not found' } };
    return { statusCode: 200, body: found };
  }

  if (req.method === 'POST') {
    const body =
      typeof req.body === 'object' && req.body
        ? { id: randomUUID(), ...(req.body as object) }
        : { id: randomUUID(), value: req.body };
    items.push(body);
    store.set(bucketId, items);
    return { statusCode: 201, body };
  }

  if ((req.method === 'PUT' || req.method === 'PATCH') && idParam) {
    const idx = items.findIndex((i) => String(i?.id) === String(idParam));
    if (idx < 0) return { statusCode: 404, body: { error: 'Not found' } };
    const next = {
      ...items[idx],
      ...(typeof req.body === 'object' && req.body ? req.body : { value: req.body }),
      id: items[idx].id
    };
    items[idx] = next;
    store.set(bucketId, items);
    return { statusCode: 200, body: next };
  }

  if (req.method === 'DELETE' && idParam) {
    const next = items.filter((i) => String(i?.id) !== String(idParam));
    if (next.length === items.length) {
      return { statusCode: 404, body: { error: 'Not found' } };
    }
    store.set(bucketId, next);
    return { statusCode: 204, body: null };
  }

  return { statusCode: 405, body: { error: 'Method not allowed' } };
}

function paramId(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

export function handleCrud(
  req: Request,
  _res: Response,
  store: BucketStore,
  bucketId: string
): CrudResult {
  return applyCrud(store, bucketId, {
    method: req.method,
    id: paramId(req.params.id),
    body: req.body
  });
}
