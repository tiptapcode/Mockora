'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import type { Organization } from '@mockora/shared';
import { listOrganizationsPage, type OrganizationListItem } from '@/lib/api';
import { RECENT_ORGS_KEY, pushRecent, readRecents, type RecentItem } from '@/lib/recents';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

type Option = { id: string; name: string; group: 'recent' | 'all'; meta?: string };
type Loader = typeof listOrganizationsPage;
type Row =
  | { kind: 'heading'; key: string; label: string }
  | { kind: 'option'; key: string; option: Option; index: number };

const PAGE_SIZE = 50;
const OPTION_SIZE = 36;
const HEADING_SIZE = 28;
const DEFAULT_VIEWPORT = { width: 280, height: 352 } as const;
const LOAD_MORE_WITHIN = 8;

/**
 * Issue 3: a searchable organization switcher (ARIA combobox) that copes
 * with hundreds of organizations: it searches on the server as you type,
 * virtualizes the list and fetches the next page as you near the end,
 * lists recent organizations first, and works with the keyboard (arrows,
 * Home/End, Enter, Escape).
 */
export function OrgSwitcher(props: {
  currentId: string | null;
  organizations: Organization[];
  onSelect: (id: string) => void;
  disabled?: boolean;
  /** tests inject a fake */
  load?: Loader;
  debounceMs?: number;
  /** tests pin the list viewport; jsdom has no layout */
  viewportHeight?: number;
  /** tests inject storage for recents (jsdom's localStorage is blocked) */
  storage?: StorageLike;
}) {
  const load = props.load ?? listOrganizationsPage;
  const debounceMs = props.debounceMs ?? 150;
  const listId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<OrganizationListItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);
  const [recents, setRecents] = useState<RecentItem[]>([]);
  const request = useRef(0);

  const current = props.organizations.find((o) => o.id === props.currentId) ?? null;

  useEffect(() => {
    if (open) setRecents(readRecents(RECENT_ORGS_KEY, props.storage));
  }, [open, props.storage]);

  const fetchPage = useCallback(
    async (q: string, after: string | null) => {
      const ticket = ++request.current;
      setLoading(true);
      try {
        const page = await load({ q, cursor: after, limit: PAGE_SIZE });
        if (ticket !== request.current) return;
        setFailed(false);
        setItems((prev) => (after && prev ? [...prev, ...page.organizations] : page.organizations));
        setCursor(page.nextCursor);
        setTotal(page.total);
      } catch {
        if (ticket !== request.current) return;
        // fall back to the organizations the Studio already has
        setFailed(true);
        const needle = q.toLowerCase();
        setItems(
          props.organizations
            .filter((o) => !needle || o.name.toLowerCase().includes(needle))
            .map((o) => ({ ...o, workspaceCount: 0 }))
        );
        setCursor(null);
        setTotal(null);
      } finally {
        if (ticket === request.current) setLoading(false);
      }
    },
    [load, props.organizations]
  );

  // search as you type (debounced)
  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => void fetchPage(query.trim(), null), query ? debounceMs : 0);
    return () => window.clearTimeout(t);
  }, [open, query, fetchPage, debounceMs]);

  const options = useMemo<Option[]>(() => {
    const out: Option[] = [];
    const q = query.trim().toLowerCase();
    const known = new Set(props.organizations.map((o) => o.id));
    if (!q) {
      for (const r of recents.filter((r) => known.has(r.id)).slice(0, 5)) out.push({ id: r.id, name: r.name, group: 'recent' });
    }
    const recentIds = new Set(out.map((o) => o.id));
    for (const o of items ?? []) {
      if (recentIds.has(o.id)) continue;
      out.push({
        id: o.id,
        name: o.name,
        group: 'all',
        meta: failed ? undefined : `${o.workspaceCount} workspace${o.workspaceCount === 1 ? '' : 's'}`
      });
    }
    return out;
  }, [items, recents, query, props.organizations, failed]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    let lastGroup: Option['group'] | null = null;
    for (const [index, opt] of options.entries()) {
      if (opt.group !== lastGroup) {
        lastGroup = opt.group;
        out.push({
          kind: 'heading',
          key: `h-${opt.group}`,
          label: opt.group === 'recent' ? 'Recent' : 'All organizations'
        });
      }
      out.push({ kind: 'option', key: `${opt.group}-${opt.id}`, option: opt, index });
    }
    return out;
  }, [options]);

  const count = options.length;

  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, count - 1)));
  }, [count]);

  const viewport = useMemo(
    () => (props.viewportHeight != null ? { width: DEFAULT_VIEWPORT.width, height: props.viewportHeight } : DEFAULT_VIEWPORT),
    [props.viewportHeight]
  );
  const pinViewport = props.viewportHeight != null;

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listRef.current,
    estimateSize: (i) => (rows[i]?.kind === 'option' ? OPTION_SIZE : HEADING_SIZE),
    overscan: 8,
    initialRect: viewport,
    getItemKey: (i) => rows[i]?.key ?? i,
    ...(pinViewport
      ? {
          observeElementRect: (_instance: Virtualizer<HTMLDivElement, Element>, cb: (rect: { width: number; height: number }) => void) => {
            cb(viewport);
            return () => undefined;
          },
          // jsdom does not fire scroll when scrollTop changes; dispatch on a microtask so React is not mid-render
          scrollToFn: (offset: number, _opts: { adjustments?: number; behavior?: ScrollBehavior }, instance: Virtualizer<HTMLDivElement, Element>) => {
            const el = instance.scrollElement;
            if (!(el instanceof HTMLElement)) return;
            el.scrollTop = offset;
            queueMicrotask(() => el.dispatchEvent(new Event('scroll')));
          }
        }
      : {})
  });

  const virtualItems = virtualizer.getVirtualItems();
  const lastVisible = virtualItems.at(-1)?.index ?? -1;

  // Keep the active option in the document so aria-activedescendant stays valid
  // even if the virtual window has not yet caught up with scrollToIndex.
  const paintedItems = useMemo(() => {
    const items = [...virtualItems];
    const row = rows.findIndex((r) => r.kind === 'option' && r.index === active);
    if (row >= 0 && !items.some((v) => v.index === row)) {
      let start = 0;
      for (let i = 0; i < row; i++) start += rows[i]?.kind === 'option' ? OPTION_SIZE : HEADING_SIZE;
      const size = OPTION_SIZE;
      items.push({ key: rows[row]!.key, index: row, start, end: start + size, size, lane: 0 });
    }
    return items;
  }, [virtualItems, rows, active]);
  const loadMoreState = useRef({ cursor, loading, query, fetchPage });
  loadMoreState.current = { cursor, loading, query, fetchPage };

  const loadMore = useCallback(() => {
    const s = loadMoreState.current;
    if (s.cursor && !s.loading) void s.fetchPage(s.query.trim(), s.cursor);
  }, []);

  // next server page as the last rendered row nears the end
  useEffect(() => {
    if (!open || lastVisible < 0 || lastVisible < rows.length - LOAD_MORE_WITHIN) return;
    loadMore();
  }, [open, lastVisible, rows.length, loadMore, cursor, loading]);

  // keep the active option in the virtual window so aria-activedescendant stays valid
  useEffect(() => {
    if (!open) return;
    const row = rows.findIndex((r) => r.kind === 'option' && r.index === active);
    if (row >= 0) virtualizer.scrollToIndex(row, { align: 'auto' });
  }, [active, open, rows, virtualizer]);

  const close = () => {
    setOpen(false);
    setQuery('');
    setActive(0);
  };

  const choose = (opt: Option) => {
    pushRecent(RECENT_ORGS_KEY, { id: opt.id, name: opt.name }, 8, props.storage);
    close();
    inputRef.current?.blur();
    if (opt.id !== props.currentId) props.onSelect(opt.id);
  };

  const moveActive = (next: number) => {
    const clamped = Math.max(0, Math.min(count - 1, next));
    setActive(clamped);
    if (clamped >= count - LOAD_MORE_WITHIN) loadMore();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'Enter')) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (!open) return;
    const moves: Record<string, () => void> = {
      ArrowDown: () => moveActive(active + 1),
      ArrowUp: () => moveActive(active - 1),
      Home: () => moveActive(0),
      End: () => moveActive(count - 1),
      PageDown: () => moveActive(active + 10),
      PageUp: () => moveActive(active - 10),
      Enter: () => {
        if (options[active]) choose(options[active]!);
      },
      Escape: () => {
        close();
      }
    };
    const run = moves[e.key];
    if (!run) {
      if (e.key === 'Tab') close();
      return;
    }
    e.preventDefault();
    run();
  };

  const optionId = (i: number) => `${listId}-opt-${i}`;
  const statusText = loading
    ? 'Searching…'
    : items && options.length === 0
      ? 'No organizations match'
      : total !== null && total > (items?.length ?? 0)
        ? `Showing ${items?.length ?? 0} of ${total}`
        : null;

  return (
    <div className={`org-switcher${open ? ' is-open' : ''}`}>
      <input
        ref={inputRef}
        className="org-switcher-input"
        role="combobox"
        aria-label="Organization"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && count > 0 ? optionId(active) : undefined}
        placeholder={current?.name ?? 'Choose organization'}
        value={open ? query : current?.name ?? ''}
        disabled={props.disabled}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          // a click on an option keeps focus logic simple: mousedown prevents blur
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node)) close();
        }}
      />
      {open ? (
        <div className="org-switcher-popover">
          <div
            id={listId}
            ref={listRef}
            className="org-switcher-list"
            role="listbox"
            aria-label="Organizations"
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="org-switcher-spacer" style={{ height: virtualizer.getTotalSize() }}>
              {paintedItems.map((v) => {
                const row = rows[v.index];
                if (!row) return null;
                return (
                  <div
                    key={v.key}
                    className="org-switcher-row"
                    style={{
                      height: v.size,
                      transform: `translateY(${v.start}px)`
                    }}
                  >
                    {row.kind === 'heading' ? (
                      <div className="org-switcher-group" role="presentation" title={row.label}>
                        {row.label}
                      </div>
                    ) : (
                      <div
                        id={optionId(row.index)}
                        data-index={row.index}
                        role="option"
                        aria-selected={row.index === active}
                        data-current={row.option.id === props.currentId || undefined}
                        className={`org-switcher-option${row.index === active ? ' is-active' : ''}${row.option.id === props.currentId ? ' is-current' : ''}`}
                        title={row.option.meta ? `${row.option.name} · ${row.option.meta}` : row.option.name}
                        onMouseEnter={() => setActive(row.index)}
                        onClick={() => choose(row.option)}
                      >
                        <span className="org-switcher-name">{row.option.name}</span>
                        {row.option.meta ? <span className="org-switcher-meta">{row.option.meta}</span> : null}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          {statusText ? (
            <div className="org-switcher-status" role="status" aria-live="polite">
              {statusText}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
