'use client';

import { useEffect, useRef, useState } from 'react';
import type { Organization } from '@mockora/shared';
import { errorMessage, listWorkspacesPage, type WorkspaceListItem } from '@/lib/api';
import { Select } from './ui/Select';

type Loader = typeof listWorkspacesPage;
type Sort = 'name' | 'recent';

const PAGE_SIZE = 50;

export function relativeTime(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(t).toLocaleDateString();
}

/**
 * Issue 3: "View all workspaces": search, sort by name or most recent
 * activity, filter by organization, and page through on the server (an
 * opaque cursor per page; Previous keeps the cursors it has seen).
 */
export function WorkspacesBrowser(props: {
  organizations: Organization[];
  initialOrgId?: string | null;
  onOpen: (workspaceId: string) => void;
  onBack: () => void;
  disabled?: boolean;
  load?: Loader;
  debounceMs?: number;
}) {
  const load = props.load ?? listWorkspacesPage;
  const debounceMs = props.debounceMs ?? 200;
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [sort, setSort] = useState<Sort>('recent');
  const [orgId, setOrgId] = useState<string>(props.initialOrgId ?? '');
  // cursors[i] opens page i (page 0 has none); they belong to one search,
  // sort and filter, so a new one starts again at page 1
  const key = `${debounced}\u0000${sort}\u0000${orgId}`;
  const [paging, setPaging] = useState<{ key: string; cursors: (string | null)[]; index: number }>({ key, cursors: [null], index: 0 });
  const current = paging.key === key ? paging : { key, cursors: [null], index: 0 };
  const pageIndex = current.index;
  const [rows, setRows] = useState<WorkspaceListItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const ticket = useRef(0);

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query.trim()), query ? debounceMs : 0);
    return () => window.clearTimeout(t);
  }, [query, debounceMs]);

  const cursor = current.cursors[pageIndex] ?? null;
  useEffect(() => {
    const mine = ++ticket.current;
    const ac = new AbortController();
    setLoading(true);
    load({ q: debounced, sort, organizationId: orgId || null, limit: PAGE_SIZE, cursor, signal: ac.signal })
      .then((page) => {
        if (mine !== ticket.current) return;
        setRows(page.workspaces);
        setNext(page.nextCursor);
        setTotal(page.total);
        setError(null);
      })
      .catch((err) => {
        if (mine !== ticket.current || ac.signal.aborted) return;
        setError(errorMessage(err, 'Could not load workspaces'));
      })
      .finally(() => {
        if (mine === ticket.current) setLoading(false);
      });
    return () => ac.abort();
  }, [load, debounced, sort, orgId, cursor]);

  // The whole row opens the workspace. The name stays a real <button> (the one tab stop,
  // Enter and Space click it and the click bubbles here), so keyboard and screen-reader
  // users lose nothing. Dragging to select text in a row does not open it.
  const openFromRow = (id: string) => {
    if (props.disabled) return;
    if (typeof window !== 'undefined' && (window.getSelection?.()?.toString() ?? '') !== '') return;
    props.onOpen(id);
  };

  const from = rows.length ? pageIndex * PAGE_SIZE + 1 : 0;
  const to = pageIndex * PAGE_SIZE + rows.length;

  return (
    <section className="ws-browser" aria-labelledby="ws-browser-title">
      <div className="ws-browser-head">
        <button type="button" className="btn ghost sm" onClick={props.onBack}>
          ← Home
        </button>
        <h1 id="ws-browser-title">All workspaces</h1>
      </div>
      <div className="ws-browser-tools" role="search">
        <input
          type="search"
          className="ws-browser-search"
          aria-label="Search workspaces"
          placeholder="Search by workspace, team or organization"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          maxLength={200}
        />
        <Select aria-label="Organization filter" value={orgId} onChange={(e) => setOrgId(e.target.value)}>
          <option value="">All organizations</option>
          {props.organizations.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          <option value="recent">Most recent</option>
          <option value="name">Name A–Z</option>
        </Select>
      </div>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="ws-browser-table-wrap" aria-busy={loading || undefined}>
        <table className="ws-browser-table">
          <thead>
            <tr>
              <th scope="col">Workspace</th>
              <th scope="col">Organization</th>
              <th scope="col">Environments</th>
              <th scope="col">Last activity</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((w) => (
              <tr key={w.id} className={`ws-browser-row${props.disabled ? '' : ' is-clickable'}`} onClick={() => openFromRow(w.id)}>
                <td>
                  <button type="button" className="ws-browser-open" disabled={props.disabled}>
                    {w.name}
                  </button>
                  {w.department ? <span className="ws-browser-dept">{w.department}</span> : null}
                </td>
                <td>{w.organizationName ?? '—'}</td>
                <td>{w.environmentCount}</td>
                <td title={w.lastActivityAt ?? undefined}>{relativeTime(w.lastActivityAt)}</td>
              </tr>
            ))}
            {!loading && rows.length === 0 ? (
              <tr>
                <td colSpan={4} className="muted">
                  {debounced ? `No workspaces match “${debounced}”.` : 'No workspaces yet.'}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <nav className="ws-browser-pager" aria-label="Pages">
        <span className="muted" aria-live="polite">
          {loading ? 'Loading…' : total ? `${from}–${to} of ${total}` : ''}
        </span>
        <button type="button" className="btn ghost sm" disabled={loading || pageIndex === 0} onClick={() => setPaging({ ...current, index: Math.max(0, pageIndex - 1) })}>
          Previous
        </button>
        <button
          type="button"
          className="btn ghost sm"
          disabled={loading || !next}
          onClick={() => setPaging({ key, cursors: [...current.cursors.slice(0, pageIndex + 1), next], index: pageIndex + 1 })}
        >
          Next
        </button>
      </nav>
    </section>
  );
}
