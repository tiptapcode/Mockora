import type { NextFunction, Request, Response } from 'express';
import type { ApiKeyRecord, AuthRole } from '@mockora/shared';
import { ApiKeyStore, extractBearer, isLegacyIssuedKey } from './api-keys.js';
import { oidcEnabled } from './oidc.js';
import { isApiPath } from './route-policy.js';
import { verifySession, type SessionClaims } from './session.js';
import { authRequiredSetting } from '../config.js';
import type { ShareScope } from './scope.js';

export type AuthedRequest = Request & {
  apiKey?: ApiKeyRecord;
  session?: SessionClaims;
  role?: AuthRole;
  /** D9: authenticated with an issued legacy key (mkr_). */
  legacyKey?: boolean;
  /** D1: a credential was presented but did not verify. The route policy answers 401. */
  authFailed?: boolean;
  /**
   * F1: what a share-only session may list. `null` = instance-wide (no limit),
   * `undefined` = not resolved yet for this request.
   */
  shareScope?: ShareScope | null;
};

/** Who a request acts as: the token creator for audit and the M3 role cap. */
export function principalOf(req: AuthedRequest): string {
  if (req.session) return `session:${req.session.sub}`;
  if (req.apiKey) return req.apiKey.createdBy && req.apiKey.kind === 'personal'
    ? req.apiKey.createdBy
    : `key:${req.apiKey.id}`;
  return 'local';
}

export type Identity =
  | { kind: 'none' }
  | { kind: 'failed' }
  | { kind: 'session'; session: SessionClaims; role: AuthRole }
  | { kind: 'key'; key: ApiKeyRecord; legacyKey: boolean };

/**
 * Who a bearer is right now. Disable, revoke and cascade are read fresh, so
 * this is also how an open SSE stream is re-checked (R3-1).
 */
export async function identify(keys: ApiKeyStore, raw: string | null | undefined): Promise<Identity> {
  if (!raw) return { kind: 'none' };
  const session = verifySession(raw);
  if (session) {
    const principal = `session:${session.sub}`;
    // fresh read (one primary-key lookup): a disable on another instance applies at once
    const state = await keys.principalState(principal, true);
    // N6: a disabled user's sessions are rejected, and stay revoked
    // after re-enabling (only sessions issued later work again)
    if (state?.disabled || (state?.sessionsRevokedAt && session.iat * 1000 < state.sessionsRevokedAt)) {
      return { kind: 'failed' };
    }
    // N5: the first claim seeds the role; later claims can only lower it
    const role = await keys.notePrincipalRole(principal, session.role);
    return { kind: 'session', session: { ...session, role }, role };
  }
  const key = await keys.verify(raw);
  if (!key) return { kind: 'failed' };
  return { kind: 'key', key, legacyKey: isLegacyIssuedKey(raw) };
}

/**
 * Identifies the caller of an API request (any spelling of /api, N1/N2).
 * It never allows or denies anything itself: the matched route's policy
 * (route-policy.ts) does, so no decision depends on req.path.
 */
export function createAuthMiddleware(keys: ApiKeyStore) {
  return async (req: AuthedRequest, _res: Response, next: NextFunction) => {
    if (!isApiPath(req.path)) return next();
    try {
      const who = await identify(keys, extractBearer(req));
      if (who.kind === 'failed') req.authFailed = true;
      else if (who.kind === 'session') {
        req.session = who.session;
        req.role = who.role;
      } else if (who.kind === 'key') {
        req.apiKey = who.key;
        req.role = who.key.role;
        req.legacyKey = who.legacyKey;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Whether route roles are checked at all (otherwise anonymous callers pass). */
export function rolesEnforced() {
  return authRequiredSetting() || oidcEnabled();
}
