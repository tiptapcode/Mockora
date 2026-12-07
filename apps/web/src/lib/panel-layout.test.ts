import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EDITOR_MIN,
  LOGS_DETAIL_MIN,
  LOGS_LIST_MIN,
  LOGS_SPLITTER,
  LOGS_SPLIT_STORAGE_KEY,
  RIGHT_PANEL_ABS_MAX,
  RIGHT_PANEL_DEFAULT,
  RIGHT_PANEL_MIN,
  RIGHT_PANEL_STORAGE_KEY,
  WORKSPACE_GUTTERS,
  clampLogsListHeight,
  clampRightPanelWidth,
  loadLogsSplit,
  loadRightPanelLayout,
  logsListMax,
  rightPanelMax,
  saveLogsSplit,
  saveRightPanelLayout
} from './panel-layout';

function memoryStore() {
  const data = new Map<string, string>();
  return { data, store: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) } };
}

describe('right panel width', () => {
  it('clamps to the min, the 720 cap, and the room left for the editor', () => {
    const room = (vw: number, left: number) => vw - left - EDITOR_MIN - WORKSPACE_GUTTERS;
    const cases: [string, number, number, number, number][] = [
      ['below min', 100, 1600, 260, RIGHT_PANEL_MIN],
      ['default fits', 380, 1600, 260, 380],
      ['absolute max on a wide window', 5000, 1600, 260, RIGHT_PANEL_ABS_MAX],
      ['room left after the editor', 700, 1200, 260, room(1200, 260)],
      ['more room when the left panel is collapsed', 700, 1000, 0, room(1000, 0)],
      ['keeps the min when the window is too narrow', 500, 1101, 550, RIGHT_PANEL_MIN],
      ['NaN falls back to the default', Number.NaN, Infinity, 0, RIGHT_PANEL_DEFAULT],
      ['Infinity falls back to the default', Infinity, Infinity, 0, RIGHT_PANEL_DEFAULT],
      ['rounds', 333.4, Infinity, 0, 333]
    ];
    for (const [name, width, vw, left, want] of cases) {
      assert.equal(clampRightPanelWidth(width, vw, left), want, name);
    }
    assert.ok(rightPanelMax(1200, 0) > rightPanelMax(1200, 260));
    assert.equal(rightPanelMax(3000, 0), RIGHT_PANEL_ABS_MAX);
  });

  it('persists, and falls back to the default on bad or missing stored values', () => {
    const { data, store } = memoryStore();
    assert.deepEqual(loadRightPanelLayout(store), { width: RIGHT_PANEL_DEFAULT });
    saveRightPanelLayout({ width: 450 }, store);
    assert.deepEqual(loadRightPanelLayout(store), { width: 450 });
    data.set(RIGHT_PANEL_STORAGE_KEY, JSON.stringify({ width: 99999 }));
    assert.deepEqual(loadRightPanelLayout(store), { width: RIGHT_PANEL_ABS_MAX });
    for (const bad of [JSON.stringify({ width: 'wide' }), '{nope']) {
      data.set(RIGHT_PANEL_STORAGE_KEY, bad);
      assert.deepEqual(loadRightPanelLayout(store), { width: RIGHT_PANEL_DEFAULT }, bad);
    }
    assert.deepEqual(loadRightPanelLayout(null), { width: RIGHT_PANEL_DEFAULT });
    assert.doesNotThrow(() => saveRightPanelLayout({ width: 1 }, null));
    assert.doesNotThrow(() =>
      saveRightPanelLayout({ width: 1 }, { getItem: () => null, setItem: () => { throw new Error('quota'); } })
    );
  });
});

describe('Logs / output split', () => {
  it('keeps both sections at least their minimum height', () => {
    const maxAt = (h: number) => Math.max(LOGS_LIST_MIN, h - LOGS_DETAIL_MIN - LOGS_SPLITTER);
    const cases: [string, number, number, number][] = [
      ['below min', 10, 700, LOGS_LIST_MIN],
      ['in range', 300, 700, 300],
      ['above max', 9999, 700, maxAt(700)],
      ['panel too short for both still keeps the list min', 500, 100, LOGS_LIST_MIN],
      ['NaN falls back to the list min', Number.NaN, 700, LOGS_LIST_MIN]
    ];
    for (const [name, height, container, want] of cases) {
      assert.equal(clampLogsListHeight(height, container), want, name);
    }
    assert.equal(logsListMax(700), maxAt(700));
    assert.equal(logsListMax(100), LOGS_LIST_MIN);
  });

  it('persists a dragged height; the default is null (tight)', () => {
    const { data, store } = memoryStore();
    assert.deepEqual(loadLogsSplit(store), { height: null });
    saveLogsSplit({ height: 240 }, store);
    assert.deepEqual(loadLogsSplit(store), { height: 240 });
    saveLogsSplit({ height: null }, store);
    assert.deepEqual(loadLogsSplit(store), { height: null });
    for (const bad of ['{"height":-5}', '{"height":0}', '{"height":"tall"}', '{"height":null}', '{}', '{oops']) {
      data.set(LOGS_SPLIT_STORAGE_KEY, bad);
      assert.deepEqual(loadLogsSplit(store), { height: null }, bad);
    }
    assert.deepEqual(loadLogsSplit(null), { height: null });
  });
});
