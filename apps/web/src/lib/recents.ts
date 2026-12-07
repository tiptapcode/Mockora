/**
 * Issue 3: recently opened organizations and workspaces (newest first),
 * kept in localStorage. Names are stored so a recent item can show before
 * its list has loaded.
 */
import { storage, type StorageLike } from './browser-storage';

export type RecentItem = { id: string; name: string; at: number; organizationId?: string };

export const RECENT_ORGS_KEY = 'mockora.recentOrgs';
export const RECENT_WORKSPACES_KEY = 'mockora.recentWorkspaces';

export function readRecents(key: string, store: StorageLike | null = storage()): RecentItem[] {
  try {
    const v = JSON.parse(store?.getItem(key) ?? '[]') as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is RecentItem => Boolean(x) && typeof x.id === 'string' && typeof x.name === 'string' && typeof x.at === 'number');
  } catch {
    return [];
  }
}

export function pushRecent(key: string, item: Omit<RecentItem, 'at'>, max = 8, store: StorageLike | null = storage(), now = Date.now()): RecentItem[] {
  const next = [{ ...item, at: now }, ...readRecents(key, store).filter((x) => x.id !== item.id)].slice(0, max);
  try {
    store?.setItem(key, JSON.stringify(next));
  } catch {
    /* not persisted */
  }
  return next;
}

/**
 * Home list: workspaces opened recently (newest first), then the most
 * recently changed ones, up to `max`. Recents that no longer exist drop out.
 */
export function recentWorkspaces<W extends { id: string; updatedAt?: string }>(workspaces: readonly W[], recents: readonly RecentItem[], max = 6): W[] {
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const out: W[] = [];
  for (const r of recents) {
    const w = byId.get(r.id);
    if (w && !out.includes(w)) out.push(w);
    if (out.length >= max) return out;
  }
  const rest = workspaces.filter((w) => !out.includes(w)).sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return [...out, ...rest].slice(0, max);
}
