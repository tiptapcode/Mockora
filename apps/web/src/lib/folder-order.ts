import type { EnvironmentDefinition, FolderDefinition } from '@mockora/shared';

/**
 * FD-2: folder drags carry their own data type, so an environment row (which
 * reads `text/plain`) never picks a folder up.
 */
export const FOLDER_DRAG_TYPE = 'application/x-mockora-folder';

export type FolderDrag = { envId: string; folderId: string };

export function encodeFolderDrag(drag: FolderDrag): string {
  return JSON.stringify(drag);
}

export function decodeFolderDrag(raw: string | null | undefined): FolderDrag | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<FolderDrag>;
    return typeof v.envId === 'string' && typeof v.folderId === 'string'
      ? { envId: v.envId, folderId: v.folderId }
      : null;
  } catch {
    return null;
  }
}

/** True when a DataTransfer (or its `types`) belongs to a folder drag. */
export function isFolderDrag(types: readonly string[] | DOMStringList | undefined): boolean {
  if (!types) return false;
  return Array.from(types as ArrayLike<string>).includes(FOLDER_DRAG_TYPE);
}

/**
 * FD-2 / FD-3: the new folder order for a drop, or null when nothing should
 * change (a drop on another environment, on itself, or on an unknown folder).
 */
export function planFolderDrop(
  drag: FolderDrag | null,
  target: FolderDrag,
  folderIds: readonly string[]
): string[] | null {
  if (!drag || drag.envId !== target.envId) return null;
  if (drag.folderId === target.folderId) return null;
  const from = folderIds.indexOf(drag.folderId);
  const to = folderIds.indexOf(target.folderId);
  if (from < 0 || to < 0) return null;
  const next = [...folderIds];
  next.splice(from, 1);
  next.splice(to, 0, drag.folderId);
  return next;
}

/** FD-6: move up (-1) or down (+1); null at either end. */
export function moveFolderBy(
  folderIds: readonly string[],
  folderId: string,
  delta: -1 | 1
): string[] | null {
  const from = folderIds.indexOf(folderId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= folderIds.length) return null;
  const next = [...folderIds];
  next.splice(from, 1);
  next.splice(to, 0, folderId);
  return next;
}

/** FD-1: array order is the source of truth; sortOrder is rewritten 0..n-1. */
export function orderFolders(folders: readonly FolderDefinition[], orderedIds: readonly string[]): FolderDefinition[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  return orderedIds
    .map((id) => byId.get(id))
    .filter((f): f is FolderDefinition => Boolean(f))
    .map((f, index) => ({ ...f, sortOrder: index }));
}

/**
 * FD-5: on a failed save, put back only the folder order. Anything else that
 * changed in the meantime (routes, settings, a newer version) is kept.
 */
export function rollbackFolderOrder(
  environments: EnvironmentDefinition[],
  envId: string,
  previousFolders: FolderDefinition[]
): EnvironmentDefinition[] {
  return environments.map((e) => (e.id === envId ? { ...e, folders: previousFolders } : e));
}

/** U6: rename one folder; a blank or unchanged name changes nothing (null). */
export function renameFolder(
  folders: readonly FolderDefinition[],
  folderId: string,
  name: string
): FolderDefinition[] | null {
  const next = name.trim().slice(0, 120);
  const current = folders.find((f) => f.id === folderId);
  if (!current || !next || next === current.name) return null;
  return folders.map((f) => (f.id === folderId ? { ...f, name: next } : f));
}
