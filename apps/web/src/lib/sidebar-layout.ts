/**
 * Issue 5: the left panel's width and collapsed state, kept in
 * localStorage so they survive reloads.
 */

import { storage, type StorageLike } from './browser-storage';

export const SIDEBAR_DEFAULT = 260;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 560;
export const SIDEBAR_STORAGE_KEY = 'mockora.sidebar';

export type SidebarLayout = { width: number; collapsed: boolean };

/** Never wider than half the window, so the editor always has room. */
export function sidebarMax(viewportWidth: number) {
  return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.floor(viewportWidth / 2)));
}

export function clampSidebarWidth(width: number, viewportWidth = Infinity) {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT;
  return Math.round(Math.min(sidebarMax(viewportWidth), Math.max(SIDEBAR_MIN, width)));
}

/** A saved width is also held to min(560px, 50vw) of the window it is restored in. */
export function loadSidebarLayout(store: StorageLike | null = storage(), viewportWidth = Infinity): SidebarLayout {
  try {
    const raw = store?.getItem(SIDEBAR_STORAGE_KEY);
    if (!raw) return { width: SIDEBAR_DEFAULT, collapsed: false };
    const v = JSON.parse(raw) as Partial<SidebarLayout>;
    return {
      width: clampSidebarWidth(typeof v.width === 'number' ? v.width : SIDEBAR_DEFAULT, viewportWidth),
      collapsed: v.collapsed === true
    };
  } catch {
    return { width: SIDEBAR_DEFAULT, collapsed: false };
  }
}

export function saveSidebarLayout(layout: SidebarLayout, store: StorageLike | null = storage()) {
  try {
    store?.setItem(SIDEBAR_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    /* private mode or quota: the layout just does not persist */
  }
}

/** Ctrl+B (Cmd+B on macOS) toggles the panel, unless a text field has focus. */
export function isSidebarShortcut(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'target'>) {
  if (e.key.toLowerCase() !== 'b' || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey)) return false;
  const t = e.target as HTMLElement | null;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.closest?.('.monaco-editor'))) return false;
  return true;
}
