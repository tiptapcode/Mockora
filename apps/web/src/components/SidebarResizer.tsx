'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Splitter } from './Splitter';
import {
  SIDEBAR_DEFAULT,
  SIDEBAR_MIN,
  clampSidebarWidth,
  isSidebarShortcut,
  loadSidebarLayout,
  saveSidebarLayout,
  sidebarMax,
  type SidebarLayout
} from '@/lib/sidebar-layout';

const viewport = () => (typeof window === 'undefined' ? 1440 : window.innerWidth);

/** Issue 5: width + collapsed state, persisted, with the Ctrl/Cmd+B shortcut. */
export function useSidebarLayout() {
  const [layout, setLayout] = useState<SidebarLayout>({ width: SIDEBAR_DEFAULT, collapsed: false });
  // The initial object is never saved: React runs effects twice in development,
  // and saving the default before the stored layout was applied would overwrite it.
  const initial = useRef(layout);

  useEffect(() => {
    setLayout(loadSidebarLayout(undefined, viewport()));
  }, []);
  useEffect(() => {
    if (layout !== initial.current) saveSidebarLayout(layout);
  }, [layout]);

  const setWidth = useCallback((width: number) => setLayout((l) => ({ ...l, width: clampSidebarWidth(width, viewport()) })), []);
  const toggle = useCallback(() => setLayout((l) => ({ ...l, collapsed: !l.collapsed })), []);
  const reset = useCallback(() => setLayout((l) => ({ ...l, width: SIDEBAR_DEFAULT })), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isSidebarShortcut(e)) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle]);

  return { ...layout, setWidth, toggle, reset };
}

const SHORTCUT = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘B' : 'Ctrl+B';

/**
 * The drag handle between the left panel and the editor: a Splitter
 * (aria-valuenow = width) plus the button that collapses or expands the
 * panel. Enter on the handle toggles as well.
 */
export function SidebarResizer(props: {
  width: number;
  collapsed: boolean;
  onWidth: (w: number) => void;
  onToggle: () => void;
  onReset: () => void;
}) {
  return (
    <div className={`sidebar-resizer${props.collapsed ? ' is-collapsed' : ''}`}>
      <button
        type="button"
        className="sidebar-toggle"
        aria-label={props.collapsed ? 'Show sidebar' : 'Hide sidebar'}
        aria-expanded={!props.collapsed}
        title={`${props.collapsed ? 'Show' : 'Hide'} sidebar (${SHORTCUT})`}
        onClick={props.onToggle}
      >
        {props.collapsed ? '›' : '‹'}
      </button>
      {props.collapsed ? null : (
        <Splitter
          className="sidebar-resize-handle splitter-handle"
          orientation="vertical"
          label="Resize sidebar"
          value={props.width}
          min={SIDEBAR_MIN}
          max={sidebarMax(viewport())}
          onChange={props.onWidth}
          onReset={props.onReset}
          onEnter={props.onToggle}
        />
      )}
    </div>
  );
}
