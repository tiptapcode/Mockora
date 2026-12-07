import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** A4 environment access tokens: `mke_` + 32 random bytes, stored as SHA-256. */
export const ENV_TOKEN_PREFIX = 'mke_';

export type EnvTokenRecord = {
  environmentId: string;
  tokenHash: string;
  tokenPrefix: string;
  createdAt: string;
};

export function hashEnvToken(raw: string) {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function generateEnvToken() {
  const raw = `${ENV_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { raw, hash: hashEnvToken(raw), prefix: raw.slice(0, 12) };
}

export function envTokenMatches(raw: string, storedHash: string) {
  const a = Buffer.from(hashEnvToken(raw), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Validate allow-list entries: hostnames, IP literals or `*.suffix`. */
export function normalizeAllowList(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') return null;
    const v = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!v) continue;
    if (!/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(v) &&
        !/^[0-9a-f:.]+$/.test(v)) {
      return null;
    }
    if (!out.includes(v)) out.push(v);
  }
  return out.slice(0, 500);
}
