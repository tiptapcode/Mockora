'use client';

import { useDeferredValue, useEffect, useState } from 'react';
import { searchRoutes } from '@/lib/api';

type Hit = {
  routeId: string;
  environmentId: string;
  workspaceId: string | null;
  method: string;
  path: string;
  name: string;
  enabled: boolean;
  responseCount: number;
};

export function RouteSearch(props: {
  workspaceId: string | null;
  onOpen: (hit: Hit) => void;
}) {
  const [q, setQ] = useState('');
  const deferred = useDeferredValue(q.trim());
  const [hits, setHits] = useState<Hit[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!deferred) {
      setHits([]);
      setError(null);
      return;
    }
    let cancelled = false;
    setBusy(true);
    searchRoutes({
      q: deferred,
      workspaceId: props.workspaceId
    })
      .then((data) => {
        if (cancelled) return;
        setHits(data.routes);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setHits([]);
        setError(err instanceof Error ? err.message : 'Search failed');
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [deferred, props.workspaceId]);

  return (
    <div className="route-search">
      <label className="route-search-field">
        <span className="route-search-icon" aria-hidden>
          ⌕
        </span>
        <span className="sr-only">Search routes</span>
        <input
          className="route-search-input"
          type="search"
          placeholder="Search routes…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Search routes"
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      {busy && deferred ? (
        <div className="route-search-meta muted">Searching…</div>
      ) : null}
      {error ? <div className="route-search-meta error-inline">{error}</div> : null}
      {deferred && !busy && !error ? (
        <div className="route-search-meta muted">
          {hits.length} match{hits.length === 1 ? '' : 'es'}
        </div>
      ) : null}
      {hits.length > 0 ? (
        <ul className="route-search-hits">
          {hits.map((hit) => (
            <li key={`${hit.environmentId}:${hit.routeId}`}>
              <button
                type="button"
                className="route-search-hit"
                onClick={() => props.onOpen(hit)}
              >
                <span className={`method-chip ${hit.method.toLowerCase()}`}>
                  {hit.method}
                </span>
                <span className="route-search-path">{hit.path}</span>
                {hit.name ? (
                  <span className="route-search-name muted">{hit.name}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
