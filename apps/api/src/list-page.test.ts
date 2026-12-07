import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeCursor, paginate, parsePageQuery, PAGE_MAX } from './list-page.js';

type Row = { id: string; name: string; at: string };
const rows: Row[] = Array.from({ length: 23 }, (_, i) => ({
  id: `id-${String(i).padStart(2, '0')}`,
  name: i % 3 === 0 ? `Alpha ${i}` : `beta ${i}`,
  at: `2026-12-${String((i % 9) + 1).padStart(2, '0')}T00:00:00.000Z`
}));
const opts = { key: (r: Row, s: string) => (s === 'recent' ? r.at : r.name.toLowerCase()), text: (r: Row) => r.name };

function walk(query: Record<string, string>) {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const page = parsePageQuery({ ...query, ...(cursor ? { cursor } : {}) })!;
    const r = paginate(rows, page, opts);
    seen.push(...r.items.map((x) => x.id));
    cursor = r.nextCursor;
    if (!cursor) return seen;
  }
  throw new Error('no end');
}

describe('issue 3: list paging', () => {
  it('no paging params means the legacy full list', () => {
    assert.equal(parsePageQuery({}), null);
  });

  it('walks every item exactly once, in order, for each sort and page size', () => {
    for (const limit of ['1', '4', '7', '50']) {
      for (const sort of ['name', 'recent']) {
        const ids = walk({ limit, sort });
        assert.equal(ids.length, rows.length, `${sort}/${limit}`);
        assert.equal(new Set(ids).size, rows.length);
      }
    }
    const recent = walk({ sort: 'recent', limit: '5' }).map((id) => rows.find((r) => r.id === id)!.at);
    assert.deepEqual(recent, [...recent].sort().reverse(), 'newest first');
  });

  it('q filters case-insensitively and the cursor keeps the filter', () => {
    const ids = walk({ q: 'ALPHA', limit: '3' });
    assert.equal(ids.length, rows.filter((r) => r.name.startsWith('Alpha')).length);
  });

  it('limits default to 50, cap at 200, and reject junk', () => {
    assert.equal(parsePageQuery({ q: 'x' })!.limit, 50);
    assert.equal(parsePageQuery({ limit: '5000' })!.limit, PAGE_MAX);
    for (const limit of ['0', '-1', '2.5', 'abc', '']) {
      assert.throws(() => parsePageQuery({ limit }), (e: { reason: string; extra: { field: string } }) => e.reason === 'validation_failed' && e.extra.field === 'limit', limit);
    }
    assert.throws(() => parsePageQuery({ sort: 'size' }), /sort must be one of/);
  });

  it('a cursor is opaque, and is refused for garbage or a different search or sort', () => {
    assert.throws(() => parsePageQuery({ cursor: 'not-a-cursor' }), (e: { reason: string }) => e.reason === 'invalid_cursor');
    const c = encodeCursor({ s: 'name', q: 'alpha', k: 'alpha 3', id: 'id-03' });
    assert.ok(parsePageQuery({ q: 'alpha', cursor: c }));
    assert.throws(() => parsePageQuery({ q: 'beta', cursor: c }), (e: { reason: string }) => e.reason === 'invalid_cursor');
    assert.throws(() => parsePageQuery({ q: 'alpha', sort: 'recent', cursor: c }), (e: { reason: string }) => e.reason === 'invalid_cursor');
  });
});
