import { randomBytes } from 'node:crypto';
import type { AuthRole } from '@mockora/shared';
import { log } from '../ops/logger.js';
import { signSession } from './session.js';

type OidcConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
};

type Discovery = {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
};

const pending = new Map<string, { nonce: string; createdAt: number }>();

export function oidcEnabled() {
  return Boolean(
    process.env.MOCKORA_OIDC_ISSUER &&
      process.env.MOCKORA_OIDC_CLIENT_ID &&
      process.env.MOCKORA_OIDC_CLIENT_SECRET &&
      process.env.MOCKORA_OIDC_REDIRECT_URI
  );
}

function config(): OidcConfig {
  return {
    issuer: process.env.MOCKORA_OIDC_ISSUER!,
    clientId: process.env.MOCKORA_OIDC_CLIENT_ID!,
    clientSecret: process.env.MOCKORA_OIDC_CLIENT_SECRET!,
    redirectUri: process.env.MOCKORA_OIDC_REDIRECT_URI!,
    scopes: process.env.MOCKORA_OIDC_SCOPES || 'openid profile email'
  };
}

let discoveryCache: Discovery | null = null;

async function discover(): Promise<Discovery> {
  if (discoveryCache) return discoveryCache;
  const cfg = config();
  const url = `${cfg.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  discoveryCache = (await res.json()) as Discovery;
  return discoveryCache;
}

function mapRole(claims: Record<string, unknown>): AuthRole {
  const raw =
    (claims.role as string) ||
    (claims['mockora_role'] as string) ||
    process.env.MOCKORA_OIDC_DEFAULT_ROLE ||
    'editor';
  if (raw === 'admin' || raw === 'viewer' || raw === 'editor') return raw;
  return 'editor';
}

export async function beginOidcLogin() {
  if (!oidcEnabled()) throw Object.assign(new Error('OIDC not configured'), { status: 501 });
  const cfg = config();
  const disco = await discover();
  const state = randomBytes(16).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  pending.set(state, { nonce, createdAt: Date.now() });
  // GC old states
  for (const [k, v] of pending) {
    if (Date.now() - v.createdAt > 10 * 60_000) pending.delete(k);
  }
  const url = new URL(disco.authorization_endpoint);
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', cfg.scopes);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  return { url: url.toString(), state };
}

export async function finishOidcLogin(code: string, state: string) {
  if (!oidcEnabled()) throw Object.assign(new Error('OIDC not configured'), { status: 501 });
  const entry = pending.get(state);
  pending.delete(state);
  if (!entry) throw Object.assign(new Error('Invalid OIDC state'), { status: 400 });

  const cfg = config();
  const disco = await discover();
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret
  });
  const tokenRes = await fetch(disco.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body
  });
  if (!tokenRes.ok) {
    const text = await tokenRes.text();
    log.warn('oidc.token_failed', { status: tokenRes.status, text: text.slice(0, 200) });
    throw Object.assign(new Error('OIDC token exchange failed'), { status: 401 });
  }
  const tokens = (await tokenRes.json()) as {
    access_token?: string;
    id_token?: string;
  };

  let profile: Record<string, unknown> = {};
  if (disco.userinfo_endpoint && tokens.access_token) {
    const u = await fetch(disco.userinfo_endpoint, {
      headers: { authorization: `Bearer ${tokens.access_token}` }
    });
    if (u.ok) profile = (await u.json()) as Record<string, unknown>;
  } else if (tokens.id_token) {
    const payload = tokens.id_token.split('.')[1];
    if (payload) {
      try {
        profile = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      } catch {
        profile = {};
      }
    }
  }

  const sub = String(profile.sub || profile.email || 'oidc-user');
  const email = profile.email ? String(profile.email) : undefined;
  const name = profile.name ? String(profile.name) : email || sub;
  const role = mapRole(profile);
  // M1: only a strict boolean true counts (some providers send "true" strings)
  const emailVerified = profile.email_verified === true;
  const session = signSession({
    sub,
    email,
    emailVerified,
    name,
    role,
    provider: 'oidc'
  });

  log.info('oidc.login', { sub, email, role });
  return { session, profile: { sub, email, name, role } };
}

export function oidcStatus() {
  return {
    enabled: oidcEnabled(),
    issuer: process.env.MOCKORA_OIDC_ISSUER || null,
    redirectUri: process.env.MOCKORA_OIDC_REDIRECT_URI || null
  };
}
