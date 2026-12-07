'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  RIGHT_PANEL_DEFAULT,
  RIGHT_PANEL_MIN,
  clampRightPanelWidth,
  loadLogsSplit,
  loadRightPanelLayout,
  rightPanelMax,
  saveLogsSplit,
  saveRightPanelLayout,
  type LogsSplitLayout,
  type RightPanelLayout
} from '@/lib/panel-layout';

/**
 * State that starts at `initial`, is replaced by the stored value after
 * mount, and is saved on every later change. The initial object itself is
 * never saved: in development React runs effects twice, and saving the
 * default before the stored value was applied would overwrite it.
 */
function usePersisted<T>(initial: T, load: () => T, save: (v: T) => void) {
  const [value, setValue] = useState<T>(initial);
  const first = useRef(initial);
  useEffect(() => {
    setValue(load());
  }, [load]);
  useEffect(() => {
    if (value !== first.current) save(value);
  }, [value, save]);
  return [value, setValue] as const;
}

const viewport = () => (typeof window === 'undefined' ? 1440 : window.innerWidth);

function useViewportWidth() {
  const [w, setW] = useState(viewport);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return w;
}

/**
 * The right panel's width. The stored width is what the user chose; the one
 * returned is held to what fits next to the left panel in the current window.
 */
export function useRightPanelWidth(leftWidth: number) {
  const [layout, setLayout] = usePersisted<RightPanelLayout>({ width: RIGHT_PANEL_DEFAULT }, loadRightPanelLayout, saveRightPanelLayout);
  const vw = useViewportWidth();
  const setWidth = useCallback(
    (width: number) => setLayout({ width: clampRightPanelWidth(width, window.innerWidth, leftWidth) }),
    [setLayout, leftWidth]
  );
  const reset = useCallback(() => setLayout({ width: RIGHT_PANEL_DEFAULT }), [setLayout]);
  return {
    width: clampRightPanelWidth(layout.width, vw, leftWidth),
    min: RIGHT_PANEL_MIN,
    max: rightPanelMax(vw, leftWidth),
    setWidth,
    reset
  };
}

/** The Logs list height: a number once dragged, null for the default tight layout. */
export function useLogsSplit() {
  const [layout, setLayout] = usePersisted<LogsSplitLayout>({ height: null }, loadLogsSplit, saveLogsSplit);
  const setHeight = useCallback((height: number) => setLayout({ height }), [setLayout]);
  const reset = useCallback(() => setLayout({ height: null }), [setLayout]);
  return { height: layout.height, setHeight, reset };
}
