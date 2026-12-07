import type { AuthRole } from './index.js';

/**
 * MCP spec M3: personal API tokens carry scopes on top of the creator's role.
 * `read` covers GETs, `write` ordinary edits, `traffic` record/replay settings,
 * env-token rotation and the §14 journal/scenario reads, `destructive` deletes,
 * cassette clear/replace and the §14 resets.
 */
export const API_TOKEN_SCOPES = ['read', 'write', 'traffic', 'destructive'] as const;
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

/** Semver of the HTTP API contract the MCP server is built against (§3). */
export const MOCKORA_API_VERSION = '1.0.0';

/** M3 / M-T9: a token can never hold scopes beyond its creator's role. */
export function scopesAllowedForRole(role: AuthRole): ApiTokenScope[] {
  if (role === 'viewer') return ['read', 'traffic'];
  return [...API_TOKEN_SCOPES];
}

export function isApiTokenScope(value: unknown): value is ApiTokenScope {
  return typeof value === 'string' && (API_TOKEN_SCOPES as readonly string[]).includes(value);
}

/** Default and maximum lifetime of a personal token, in days. */
export const API_TOKEN_DEFAULT_DAYS = 30;
export const API_TOKEN_MAX_DAYS = 365;

/** S-5: one audited write made with a scoped token (MCP). */
export interface AuditEntry {
  id: string;
  at: string;
  tokenId: string | null;
  tokenName: string | null;
  /** Who created the token (the user the write is attributed to). */
  actor: string | null;
  /**
   * L5: client-reported MCP tool name (the X-Mockora-Tool header). Not
   * verified: any token holder can send any value. Trust method/path/status.
   */
  tool: string | null;
  method: string;
  path: string;
  environmentId: string | null;
  status: number;
  result: 'ok' | 'error' | 'denied';
}
