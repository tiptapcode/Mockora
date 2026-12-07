/**
 * The right panel's width and the Logs / output split, kept in localStorage
 * so they survive reloads. Same shape as sidebar-layout.ts: pure clamp and
 * load / save functions, no React.
 */

import { storage, type StorageLike } from './browser-storage';

/* ---- right panel width ---- */

export const RIGHT_PANEL_DEFAULT = 380;
export const RIGHT_PANEL_MIN = 280;
export const RIGHT_PANEL_ABS_MAX = 720;
/** The editor keeps at least this much room whenever the window allows it. */
export const EDITOR_MIN = 400;
/** Workspace padding plus the gaps between the panels. */
export const WORKSPACE_GUTTERS = 44;
export const RIGHT_PANEL_STORAGE_KEY = 'mockora.right-panel';

export type RightPanelLayout = { width: number };

/**
 * The widest the right panel may be: the window minus the left panel (0 when
 * collapsed), the editor's minimum and the gutters, never over 720px. When
 * the window is too narrow for that, the panel keeps its minimum and the
 * editor gives way.
 */
export function rightPanelMax(viewportWidth: number, leftWidth = 0) {
  return Math.max(RIGHT_PANEL_MIN, Math.min(RIGHT_PANEL_ABS_MAX, Math.floor(viewportWidth - leftWidth - EDITOR_MIN - WORKSPACE_GUTTERS)));
}

export function clampRightPanelWidth(width: number, viewportWidth = Infinity, leftWidth = 0) {
  if (!Number.isFinite(width)) return RIGHT_PANEL_DEFAULT;
  return Math.round(Math.min(rightPanelMax(viewportWidth, leftWidth), Math.max(RIGHT_PANEL_MIN, width)));
}

export function loadRightPanelLayout(store: StorageLike | null = storage()): RightPanelLayout {
  try {
    const raw = store?.getItem(RIGHT_PANEL_STORAGE_KEY);
    if (!raw) return { width: RIGHT_PANEL_DEFAULT };
    const v = JSON.parse(raw) as Partial<RightPanelLayout>;
    return { width: clampRightPanelWidth(typeof v.width === 'number' ? v.width : RIGHT_PANEL_DEFAULT) };
  } catch {
    return { width: RIGHT_PANEL_DEFAULT };
  }
}

export function saveRightPanelLayout(layout: RightPanelLayout, store: StorageLike | null = storage()) {
  try {
    store?.setItem(RIGHT_PANEL_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    /* private mode or quota: the width just does not persist */
  }
}

/* ---- Logs / output split ---- */

export const LOGS_LIST_MIN = 72;
export const LOGS_DETAIL_MIN = 120;
/** Height of the splitter between the two sections. */
export const LOGS_SPLITTER = 6;
export const LOGS_SPLIT_STORAGE_KEY = 'mockora.logs-split';

/** `height: null` is the default: the list takes the room it needs and the output sits right under it. */
export type LogsSplitLayout = { height: number | null };

/** The tallest the Logs list may be while the output keeps its minimum. */
export function logsListMax(containerHeight: number) {
  return Math.max(LOGS_LIST_MIN, Math.floor(containerHeight - LOGS_DETAIL_MIN - LOGS_SPLITTER));
}

export function clampLogsListHeight(height: number, containerHeight = Infinity) {
  if (!Number.isFinite(height)) return LOGS_LIST_MIN;
  return Math.round(Math.min(logsListMax(containerHeight), Math.max(LOGS_LIST_MIN, height)));
}

export function loadLogsSplit(store: StorageLike | null = storage()): LogsSplitLayout {
  try {
    const raw = store?.getItem(LOGS_SPLIT_STORAGE_KEY);
    if (!raw) return { height: null };
    const v = JSON.parse(raw) as { height?: unknown };
    return { height: typeof v.height === 'number' && Number.isFinite(v.height) && v.height > 0 ? Math.round(v.height) : null };
  } catch {
    return { height: null };
  }
}

export function saveLogsSplit(layout: LogsSplitLayout, store: StorageLike | null = storage()) {
  try {
    store?.setItem(LOGS_SPLIT_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    /* private mode or quota: the split just does not persist */
  }
}
