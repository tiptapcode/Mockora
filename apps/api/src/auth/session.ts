import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthRole } from '@mockora/shared';
import { settingStr } from '../config.js';

export type SessionClaims = {
  sub: string;
  email?: string;
  /** M1: the identity provider said the email is verified (email_verified === true). */
  emailVerified?: boolean;
  name?: string;
  role: AuthRole;
  provider: 'oidc' | 'api-key' | 'dev';
  exp: number;
  iat: number;
};

function secret() {
  return (
    settingStr('MOCKORA_SESSION_SECRET') ||
    settingStr('MOCKORA_ADMIN_API_KEY') ||
    'mockora-dev-session-secret'
  );
}

function b64url(buf: Buffer | string) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.toString('base64url');
}

export function signSession(claims: Omit<SessionClaims, 'iat' | 'exp'>, ttlSec = 60 * 60 * 12) {
  const iat = Math.floor(Date.now() / 1000);
  const payload: SessionClaims = { ...claims, iat, exp: iat + ttlSec };
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac('sha256', secret()).update(body).digest();
  return `mks.${body}.${b64url(sig)}`;
}

export function verifySession(token: string | null | undefined): SessionClaims | null {
  if (!token || !token.startsWith('mks.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const body = parts[1];
  const sig = parts[2];
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret()).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try {
    const claims = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    ) as SessionClaims;
    if (!claims.exp || claims.exp < Math.floor(Date.now() / 1000)) return null;
    return claims;
  } catch {
    return null;
  }
}
