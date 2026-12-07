import type { Request, Response } from 'express';

export type BucketStore = Map<string, unknown>;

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

export function handleCrud(
  req: Request,
  res: Response,
  store: BucketStore,
  bucketId: string
): { statusCode: number; body: unknown } {
  const current = store.get(bucketId) ?? [];
  const items = asArray(current);
  const idParam = req.params.id;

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
        ? { id: crypto.randomUUID(), ...(req.body as object) }
        : { id: crypto.randomUUID(), value: req.body };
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
