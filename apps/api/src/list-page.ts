import { HttpError } from './http-errors.js';

/**
 * Issue 3: keyset pagination for the organization and workspace lists.
 * `?q=` filters by name (and slug), `?limit=` (default 50, max 200) caps a
 * page, `?cursor=` continues after the last item of the previous page. The
 * cursor is opaque base64url and remembers the sort and search it belongs
 * to, so it cannot be replayed against a different query.
 */
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;

export type ListSort = 'name' | 'recent';

export type PageQuery = {
  q: string;
  limit: number;
  sort: ListSort;
  after: { key: string; id: string } | null;
};

type CursorBody = { v: 1; s: ListSort; q: string; k: string; id: string };

export function encodeCursor(body: Omit<CursorBody, 'v'>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...body })).toString('base64url');
}

function decodeCursor(raw: string): CursorBody | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<CursorBody>;
    if (v?.v !== 1 || (v.s !== 'name' && v.s !== 'recent') || typeof v.q !== 'string' || typeof v.k !== 'string' || typeof v.id !== 'string') return null;
    return v as CursorBody;
  } catch {
    return null;
  }
}

const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);

/**
 * Null when the request asks for no paging (no q, limit, cursor or sort):
 * the caller then answers the full list exactly as before.
 */
export function parsePageQuery(query: Record<string, unknown>, sorts: readonly ListSort[] = ['name', 'recent']): PageQuery | null {
  const q = one(query.q);
  const limit = one(query.limit);
  const cursor = one(query.cursor);
  const sort = one(query.sort);
  if (q === undefined && limit === undefined && cursor === undefined && sort === undefined) return null;

  if (q !== undefined && typeof q !== 'string') throw new HttpError(400, 'validation_failed', 'q must be text', { field: 'q' });
  const text = (q ?? '').trim();
  if (text.length > 200) throw new HttpError(400, 'validation_failed', 'q must be at most 200 characters', { field: 'q' });

  let size = PAGE_DEFAULT;
  if (limit !== undefined) {
    const n = Number(limit);
    if (typeof limit !== 'string' || !/^\d+$/.test(limit) || !Number.isInteger(n) || n < 1) {
      throw new HttpError(400, 'validation_failed', `limit must be a whole number from 1 to ${PAGE_MAX}`, { field: 'limit' });
    }
    size = Math.min(n, PAGE_MAX);
  }

  const order = (sort ?? 'name') as ListSort;
  if (typeof order !== 'string' || !sorts.includes(order)) {
    throw new HttpError(400, 'validation_failed', `sort must be one of: ${sorts.join(', ')}`, { field: 'sort' });
  }

  let after: PageQuery['after'] = null;
  if (cursor !== undefined && cursor !== '') {
    const c = typeof cursor === 'string' ? decodeCursor(cursor) : null;
    if (!c) throw new HttpError(400, 'invalid_cursor', 'cursor is not valid; start again without it', { field: 'cursor' });
    if (c.s !== order || c.q !== text) {
      throw new HttpError(400, 'invalid_cursor', 'cursor belongs to a different search or sort; start again without it', { field: 'cursor' });
    }
    after = { key: c.k, id: c.id };
  }
  return { q: text, limit: size, sort: order, after };
}

export type Page<T> = { items: T[]; nextCursor: string | null; total: number };

/**
 * Filters, sorts by (key, id) and slices after the cursor. `name` sorts
 * A→Z (case-insensitive); `recent` sorts newest first by the key.
 */
export function paginate<T extends { id: string }>(
  all: readonly T[],
  page: PageQuery,
  opts: { key: (item: T, sort: ListSort) => string; text: (item: T) => string }
): Page<T> {
  const needle = page.q.toLowerCase();
  const matched = needle ? all.filter((item) => opts.text(item).toLowerCase().includes(needle)) : [...all];
  const desc = page.sort === 'recent';
  const cmp = (a: { key: string; id: string }, b: { key: string; id: string }) => {
    const byKey = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    if (byKey) return desc ? -byKey : byKey;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const keyed = matched.map((item) => ({ item, key: opts.key(item, page.sort), id: item.id }));
  keyed.sort(cmp);
  const start = page.after ? keyed.findIndex((x) => cmp(x, page.after!) > 0) : 0;
  const rest = start < 0 ? [] : keyed.slice(start);
  const slice = rest.slice(0, page.limit);
  const last = slice[slice.length - 1];
  const nextCursor =
    rest.length > page.limit && last ? encodeCursor({ s: page.sort, q: page.q, k: last.key, id: last.id }) : null;
  return { items: slice.map((x) => x.item), nextCursor, total: matched.length };
}
