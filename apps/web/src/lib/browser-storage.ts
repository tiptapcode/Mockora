export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export function storage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
