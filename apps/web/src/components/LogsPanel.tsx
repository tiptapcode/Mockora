'use client';

import type { RequestLogEntry } from '@mockora/shared';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { LOGS_LIST_MIN, clampLogsListHeight, logsListMax } from '@/lib/panel-layout';
import { Splitter } from './Splitter';
import { Select } from './ui/Select';
import { useLogsSplit } from './usePanelLayout';

function pretty(value: unknown) {
  if (value == null) return '';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  return JSON.stringify(value, null, 2);
}

function LogsPanelImpl(props: {
  logs: RequestLogEntry[];
  baseUrl?: string;
  onClear: () => void;
  onMock: (logId: string) => void;
  busy?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [modeFilter, setModeFilter] = useState('all');
  const deferredLogs = useDeferredValue(props.logs);
  const deferredFilter = useDeferredValue(filter);

  const filtered = useMemo(() => {
    return deferredLogs.filter((log) => {
      const q = deferredFilter.trim().toLowerCase();
      const matchesQuery =
        !q ||
        log.path.toLowerCase().includes(q) ||
        log.method.toLowerCase().includes(q) ||
        String(log.statusCode).includes(q);
      const matchesMode =
        modeFilter === 'all' || String(log.mode ?? '') === modeFilter;
      return matchesQuery && matchesMode;
    });
  }, [deferredLogs, deferredFilter, modeFilter]);

  const selected =
    filtered.find((l) => l.id === selectedId) ?? filtered[0] ?? null;

  // Logs / output split: by default the list is as tall as its rows need (up
  // to a cap) and the output sits right under it; dragging the splitter fixes
  // the list height, held to what the panel can show.
  const split = useLogsSplit();
  const layoutRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ container: 600, list: LOGS_LIST_MIN });
  useEffect(() => {
    const measure = () => {
      const container = layoutRef.current?.clientHeight || 600;
      const list = listRef.current?.offsetHeight ?? LOGS_LIST_MIN;
      setBox((b) => (b.container === container && b.list === list ? b : { container, list }));
    };
    measure();
    window.addEventListener('resize', measure);
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (layoutRef.current) ro?.observe(layoutRef.current);
    if (listRef.current) ro?.observe(listRef.current);
    return () => {
      window.removeEventListener('resize', measure);
      ro?.disconnect();
    };
  }, []);
  const listHeight =
    split.height === null ? Math.max(LOGS_LIST_MIN, box.list) : clampLogsListHeight(split.height, box.container);

  return (
    <div className="logs-panel">
      <div className="panel-hd">
        <h2>Logs</h2>
        <div className="row">
          {props.baseUrl ? <span className="badge">{props.baseUrl}</span> : null}
          <button className="btn" onClick={props.onClear} disabled={props.busy}>
            Clear
          </button>
        </div>
      </div>

      <div className="logs-toolbar">
        <input
          placeholder="Filter method/path/status"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Select value={modeFilter} onChange={(e) => setModeFilter(e.target.value)}>
          <option value="all">All modes</option>
          <option value="static">static</option>
          <option value="script">script</option>
          <option value="forward-mutate">forward-mutate</option>
          <option value="proxy">proxy</option>
          <option value="crud">crud</option>
          <option value="ws">ws</option>
          <option value="graphql">graphql</option>
          <option value="soap">soap</option>
          <option value="grpc">grpc</option>
          <option value="unhandled">unhandled</option>
          <option value="callback">callback</option>
        </Select>
      </div>

      <div className="logs-layout" ref={layoutRef}>
        <div
          className={`logs-list${split.height === null ? '' : ' is-sized'}`}
          ref={listRef}
          style={split.height === null ? undefined : ({ '--logs-list-h': `${listHeight}px` } as CSSProperties)}
        >
          {filtered.length === 0 ? (
            <p className="muted" style={{ padding: '0.75rem' }}>
              No requests yet. Start the mock and hit a route.
            </p>
          ) : (
            filtered.map((log) => (
              <button
                key={log.id}
                className={`log-row ${selected?.id === log.id ? 'active' : ''}`}
                onClick={() => setSelectedId(log.id)}
              >
                <div className="log-row-top">
                  <span className="log-method">{log.method}</span>
                  <span className={`log-status s${Math.floor(log.statusCode / 100)}xx`}>
                    {log.statusCode || 'drop'}
                  </span>
                </div>
                <div className="log-path">{log.path}</div>
                <div className="log-meta">
                  {log.mode ?? '—'} · {log.durationMs}ms
                  {log.fault ? ` · ${log.fault}` : ''}
                  {log.error ? ` · ${log.error}` : ''}
                </div>
              </button>
            ))
          )}
        </div>

        <Splitter
          className="logs-splitter splitter-handle"
          orientation="horizontal"
          label="Resize logs and output"
          value={listHeight}
          min={LOGS_LIST_MIN}
          max={logsListMax(box.container)}
          onChange={(h) => split.setHeight(clampLogsListHeight(h, layoutRef.current?.clientHeight ?? box.container))}
          onReset={split.reset}
        />

        <div className="logs-detail">
          {selected ? (
            <>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <strong>
                  {selected.method} {selected.path}
                </strong>
                <button
                  className="btn primary"
                  disabled={props.busy || selected.mode === 'callback'}
                  onClick={() => props.onMock(selected.id)}
                  title="Create a route from this response"
                >
                  Auto-mock
                </button>
              </div>
              <div className="muted" style={{ fontSize: '0.8rem', marginTop: 4 }}>
                {new Date(selected.timestamp).toLocaleString()} · {selected.mode} ·{' '}
                {selected.durationMs}ms
              </div>

              <div className="log-section">
                <h3>Request</h3>
                <pre>{pretty({
                  headers: selected.requestHeaders,
                  query: selected.requestQuery,
                  body: selected.requestBody
                })}</pre>
              </div>

              {selected.upstream ? (
                <div className="log-section">
                  <h3>Upstream</h3>
                  <pre>{pretty(selected.upstream)}</pre>
                </div>
              ) : null}

              <div className="log-section">
                <h3>Response {selected.statusCode || '(dropped)'}</h3>
                <pre>{pretty({
                  headers: selected.responseHeaders,
                  body: selected.responseBody,
                  fault: selected.fault,
                  error: selected.error
                })}</pre>
              </div>
            </>
          ) : (
            <p className="muted">Select a log entry to inspect.</p>
          )}
        </div>
      </div>
    </div>
  );
}

export const LogsPanel = memo(LogsPanelImpl);
