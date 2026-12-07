/**
 * SH-1: the invite token rides in the URL fragment (#token=…) so it never
 * reaches a server log. While the person signs in, it waits in
 * sessionStorage (this tab only) and is removed once used.
 */
export const PENDING_INVITE_KEY = 'mockora.pendingInvite';

const TOKEN_RE = /^mki_[A-Za-z0-9_-]{20,100}$/;

export function isInviteToken(value: string | null | undefined): value is string {
  return Boolean(value && TOKEN_RE.test(value));
}

/** The token from `#token=…`, if it looks like one. */
export function tokenFromHash(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const t = params.get('token');
  return isInviteToken(t) ? t : null;
}

type MiniStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function readPendingInvite(storage: MiniStorage | null): string | null {
  try {
    const t = storage?.getItem(PENDING_INVITE_KEY) ?? null;
    return isInviteToken(t) ? t : null;
  } catch {
    return null;
  }
}

export function savePendingInvite(storage: MiniStorage | null, token: string) {
  try {
    storage?.setItem(PENDING_INVITE_KEY, token);
  } catch {
    /* storage unavailable */
  }
}

export function clearPendingInvite(storage: MiniStorage | null) {
  try {
    storage?.removeItem(PENDING_INVITE_KEY);
  } catch {
    /* storage unavailable */
  }
}

/**
 * U4: an accept error after which the stored token can never work again
 * (mismatch, revoked, expired, invalid, used, unverified, inactive inviter,
 * any other 4xx). Only "sign in first" and network/5xx errors keep it.
 */
export function isFinalInviteError(reason: string | null, status?: number): boolean {
  if (reason === 'sign_in_required') return false;
  if (reason) return true;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 401 && status !== 429;
}
