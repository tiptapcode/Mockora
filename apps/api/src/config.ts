/**
 * CFG-1: the one place that knows every environment variable the API reads.
 *
 * Each setting has a type, a default, a group and a description. Code reads
 * values through the typed helpers below (`settingStr`, `settingInt`,
 * `settingBool`, `settingList`), always live from the environment, so a
 * value is never cached away from tests that change it. `validateSettings`
 * runs once at startup and `settingsSummary` logs what is configured: a
 * secret setting is reported only as "set" or "unset", never its value.
 *
 * docs/configuration.md documents every entry; config.test.ts fails when a
 * setting is missing from the docs or a process.env read is not declared here.
 */

export type SettingKind = 'string' | 'int' | 'bool' | 'url' | 'enum' | 'list';

export type SettingGroup =
  | 'server'
  | 'storage'
  | 'auth'
  | 'sharing'
  | 'email'
  | 'security'
  | 'runtime'
  | 'cluster'
  | 'limits';

export type SettingDef = {
  readonly name: string;
  readonly kind: SettingKind;
  readonly group: SettingGroup;
  readonly description: string;
  /** Shown in docs and used when unset. */
  readonly default?: string;
  /** Never logged or returned; the summary says only set / unset. */
  readonly secret?: boolean;
  readonly values?: readonly string[];
  readonly min?: number;
  /**
   * A bad value stops startup. Older settings only warn, so an existing
   * deployment with an unusual value keeps starting as before.
   */
  readonly strict?: boolean;
};

export const SETTINGS = [
  // ---- server ----
  { name: 'NODE_ENV', kind: 'string', group: 'server', description: 'Node environment (production, development, test).' },
  { name: 'PORT', kind: 'int', group: 'server', default: '4000', min: 1, description: 'API listen port.' },
  { name: 'MOCKORA_BIND_HOST', kind: 'string', group: 'server', description: 'Address the API binds to. Desktop defaults to 127.0.0.1.' },
  { name: 'MOCKORA_MODE', kind: 'enum', group: 'server', values: ['', 'server', 'desktop', 'local'], description: 'desktop or local forces file storage and loopback-only mocks.' },
  { name: 'MOCKORA_PUBLIC_URL', strict: true, kind: 'url', group: 'server', description: 'Public URL of the Studio web app. Used for invite and share links. Falls back to MOCKORA_WEB_ORIGIN, then the first CORS origin.' },
  { name: 'MOCKORA_WEB_ORIGIN', kind: 'url', group: 'server', description: 'Studio origin the OIDC callback redirects to.' },
  { name: 'MOCKORA_PUBLIC_HOST', kind: 'string', group: 'server', default: 'localhost', description: 'Host name shown in mock base URLs.' },
  { name: 'MOCKORA_MOCK_HOST', kind: 'string', group: 'server', description: 'Host mock servers bind to.' },
  { name: 'MOCKORA_GATEWAY_HOST', kind: 'string', group: 'server', description: 'Host used in gateway (/m) URLs.' },
  { name: 'MOCKORA_APP_VERSION', kind: 'string', group: 'server', description: 'Desktop install version (rotates the local MCP token on a new install).' },
  { name: 'CORS_ORIGINS', kind: 'list', group: 'server', description: 'Comma-separated origins allowed to call the API from a browser.' },
  { name: 'TRUST_PROXY', kind: 'bool', group: 'server', description: 'Trust one reverse proxy hop (X-Forwarded-*).' },
  { name: 'LOG_LEVEL', kind: 'enum', group: 'server', values: ['', 'debug', 'info', 'warn', 'error'], default: 'info', description: 'Log level.' },
  { name: 'HTTP_HEADERS_TIMEOUT_MS', kind: 'int', group: 'server', default: '65000', min: 1, description: 'Node http headersTimeout.' },
  { name: 'HTTP_REQUEST_TIMEOUT_MS', kind: 'int', group: 'server', default: '60000', min: 0, description: 'Node http requestTimeout.' },
  { name: 'HTTP_KEEPALIVE_TIMEOUT_MS', kind: 'int', group: 'server', default: '72000', min: 0, description: 'Node http keepAliveTimeout.' },
  { name: 'HTTP_SOCKET_TIMEOUT_MS', kind: 'int', group: 'server', default: '120000', min: 0, description: 'Node http socket timeout.' },

  // ---- storage ----
  { name: 'DATABASE_URL', kind: 'url', group: 'storage', secret: true, description: 'Postgres connection URL. Unset = file storage in MOCKORA_DATA_DIR.' },
  { name: 'REDIS_URL', kind: 'url', group: 'storage', secret: true, description: 'Redis URL (cache bus, leases, shared rate limits, optional atomic authority). Server mode only.' },
  {
    name: 'MOCKORA_REDIS_AUTHORITY',
    kind: 'bool',
    group: 'storage',
    description:
      'Use Redis Lua as the atomic sequence/scenario/cassette authority so any healthy API pod can serve the same environment. Requires REDIS_URL. Off keeps exclusive lease ownership (rollback).'
  },
  { name: 'MOCKORA_REDIS_CHANNEL', kind: 'string', group: 'storage', default: 'mockora:cache', description: 'Redis pub/sub channel for cache invalidation.' },
  { name: 'MOCKORA_DATA_DIR', kind: 'string', group: 'storage', description: 'Data directory for file storage, audit and runtime backups. Defaults to ./data.' },
  { name: 'PG_POOL_MAX', kind: 'int', group: 'storage', default: '20', min: 1, description: 'Postgres pool size.' },
  { name: 'PG_MIGRATE_RETRIES', kind: 'int', group: 'storage', default: '30', min: 1, description: 'Attempts to reach Postgres for migrations at startup.' },
  { name: 'MOCKORA_JOURNAL_MAX_BYTES', kind: 'int', group: 'storage', min: 0, description: 'Per-environment request journal cap (min 1 MiB; default 64 MB).' },
  { name: 'MOCKORA_CASSETTE_MAX_ROWS', kind: 'int', group: 'storage', default: '100000', min: 0, description: 'Newest cassette interactions kept per environment. 0 keeps every row.' },
  { name: 'MOCKORA_AUDIT_RETENTION_DAYS', kind: 'int', group: 'storage', default: '90', min: 0, description: 'Drop mcp_audit month partitions older than this many days. 0 keeps every row.' },

  // ---- auth ----
  { name: 'MOCKORA_AUTH_REQUIRED', kind: 'bool', group: 'auth', description: 'Require a credential on the API.' },
  { name: 'MOCKORA_ADMIN_API_KEY', kind: 'string', group: 'auth', secret: true, description: 'Bootstrap admin key. Setting it also turns auth on.' },
  { name: 'MOCKORA_SESSION_SECRET', kind: 'string', group: 'auth', secret: true, description: 'HMAC secret for Studio sessions. Falls back to the admin key.' },
  { name: 'MOCKORA_OIDC_ISSUER', kind: 'url', group: 'auth', description: 'OIDC issuer URL (SSO).' },
  { name: 'MOCKORA_OIDC_CLIENT_ID', kind: 'string', group: 'auth', description: 'OIDC client id.' },
  { name: 'MOCKORA_OIDC_CLIENT_SECRET', kind: 'string', group: 'auth', secret: true, description: 'OIDC client secret.' },
  { name: 'MOCKORA_OIDC_REDIRECT_URI', kind: 'url', group: 'auth', description: 'OIDC redirect URI (…/api/auth/oidc/callback).' },
  { name: 'MOCKORA_OIDC_SCOPES', kind: 'string', group: 'auth', default: 'openid profile email', description: 'OIDC scopes.' },
  { name: 'MOCKORA_OIDC_DEFAULT_ROLE', kind: 'enum', group: 'auth', values: ['', 'admin', 'editor', 'viewer'], default: 'viewer', description: 'Role a new SSO user starts with.' },
  { name: 'MOCKORA_DESKTOP_MCP_SCOPES', kind: 'list', group: 'auth', description: 'Scopes of the desktop local MCP token (never destructive).' },
  { name: 'MOCKORA_TOKEN_WRITE_LIMIT', kind: 'int', group: 'auth', default: '30', min: 1, description: 'Writes per token per window.' },
  { name: 'MOCKORA_TOKEN_WRITE_WINDOW_MS', kind: 'int', group: 'auth', default: '10000', min: 1, description: 'Token write window.' },
  { name: 'MOCKORA_ROUTE_POLICY_STRICT', kind: 'bool', group: 'auth', description: 'A route without a policy answers 500 instead of 403 (tests).' },
  { name: 'MOCKORA_ROUTE_MANIFEST', kind: 'string', group: 'auth', description: 'Tests: write the registered /api routes and policies to this file.' },

  // ---- sharing ----
  { name: 'MOCKORA_INVITE_TTL_HOURS', strict: true, kind: 'int', group: 'sharing', default: '168', min: 1, description: 'Hours an invitation link stays valid (default 7 days, max 720).' },
  { name: 'MOCKORA_INVITE_RATE_LIMIT', strict: true, kind: 'int', group: 'sharing', default: '30', min: 1, description: 'Invitations one person may create or resend per window.' },
  { name: 'MOCKORA_INVITE_RATE_WINDOW_MS', strict: true, kind: 'int', group: 'sharing', default: '3600000', min: 1, description: 'Invitation rate-limit window.' },

  // ---- email ----
  { name: 'MOCKORA_EMAIL_PROVIDER', strict: true, kind: 'enum', group: 'email', values: ['', 'log', 'resend', 'ses', 'disabled'], default: 'log', description: 'How invitation emails are sent: log (writes a redacted line, sends nothing), resend, ses or disabled.' },
  { name: 'MOCKORA_EMAIL_FROM', kind: 'string', group: 'email', description: 'From address, e.g. "Mockora <noreply@example.com>". Required for resend and ses.' },
  { name: 'RESEND_API_KEY', kind: 'string', group: 'email', secret: true, description: 'Resend API key (provider resend).' },
  { name: 'MOCKORA_SES_REGION', kind: 'string', group: 'email', description: 'AWS region for SES. Falls back to AWS_REGION.' },
  { name: 'AWS_REGION', kind: 'string', group: 'email', description: 'AWS region (SES fallback). Credentials come from the AWS default chain (env, profile, instance or task role).' },
  { name: 'MOCKORA_SES_CONFIGURATION_SET', kind: 'string', group: 'email', description: 'Optional SES configuration set name.' },

  // ---- security ----
  { name: 'MOCKORA_CASSETTE_HASH_KEY', kind: 'string', group: 'security', secret: true, description: 'Master key for cassette body HMACs. Unset = generated once and stored.' },
  { name: 'MOCKORA_FILE_ROOT', kind: 'string', group: 'security', description: 'Root for file responses. Unset = file routes answer 403.' },
  { name: 'MOCKORA_ALLOW_PRIVATE_EGRESS', kind: 'bool', group: 'security', description: 'Allow forward-mutate and record to reach private addresses.' },
  { name: 'MOCKORA_EGRESS_ALLOWLIST', kind: 'list', group: 'security', description: 'Deployment-wide extra egress allow-list hosts.' },
  { name: 'MOCKORA_REDACT_HEADERS', kind: 'list', group: 'security', description: 'Extra request headers to redact in journals.' },
  { name: 'MOCKORA_REDACT_RESPONSE_HEADERS', kind: 'list', group: 'security', description: 'Extra response headers to redact in journals.' },
  { name: 'MOCKORA_REDACT_QUERY_PARAMS', kind: 'list', group: 'security', description: 'Extra query parameters to redact in journals.' },
  { name: 'MOCKORA_DESKTOP_ALLOW_LAN', kind: 'bool', group: 'security', description: 'Desktop mocks bind beyond 127.0.0.1.' },

  // ---- runtime ----
  { name: 'MOCKORA_UPSTREAM_TIMEOUT_MS', kind: 'int', group: 'runtime', min: 1, description: 'Timeout for forward-mutate and record upstream calls.' },

  // ---- cluster ----
  { name: 'MOCKORA_LEASE_TTL_MS', kind: 'int', group: 'cluster', min: 1, description: 'Environment lease TTL (default 10 s).' },
  { name: 'MOCKORA_LEASE_RENEW_MS', kind: 'int', group: 'cluster', min: 1, description: 'Lease renew interval (default 3 s).' },
  { name: 'MOCKORA_LEASE_FENCE_MARGIN_MS', kind: 'int', group: 'cluster', min: 0, description: 'Self-fence margin before TTL (default 2 s).' },
  { name: 'MOCKORA_TAKEOVER_INTERVAL_MS', kind: 'int', group: 'cluster', default: '1000', min: 50, description: 'How often an instance looks for environments to take over.' },
  { name: 'MOCKORA_POD_HOST', kind: 'string', group: 'cluster', description: 'Address other instances reach this pod on.' },
  { name: 'POD_NAME', kind: 'string', group: 'cluster', description: 'Pod name (Kubernetes); instance id fallback.' },
  { name: 'POD_IP', kind: 'string', group: 'cluster', description: 'Pod IP (Kubernetes).' },
  { name: 'HOSTNAME', kind: 'string', group: 'cluster', description: 'Host name; instance id fallback.' },

  // ---- limits ----
  { name: 'RATE_LIMIT_MAX', kind: 'int', group: 'limits', default: '300', min: 1, description: 'Requests per window on /api for tokens (per token) and anonymous callers (per IP).' },
  { name: 'RATE_LIMIT_WINDOW_MS', kind: 'int', group: 'limits', default: '10000', min: 1, description: 'API rate-limit window. Short, so a 429 clears in seconds.' },
  { name: 'MOCKORA_STUDIO_RATE_LIMIT', kind: 'int', group: 'limits', default: '2000', min: 0, description: 'Requests per window for Studio users (per signed-in person, or per IP when sign-in is off). 0 turns it off.' }
] as const satisfies readonly SettingDef[];

export type SettingName = (typeof SETTINGS)[number]['name'];

const BY_NAME = new Map<string, SettingDef>(SETTINGS.map((s) => [s.name, s]));

export function settingDef(name: SettingName): SettingDef {
  return BY_NAME.get(name)!;
}

type Env = Record<string, string | undefined>;

function raw(name: SettingName, env: Env): string | undefined {
  const v = env[name];
  if (v === undefined) return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

/** A string setting (trimmed); the declared default when unset or blank. */
export function settingStr(name: SettingName, env: Env = process.env): string | undefined {
  return raw(name, env) ?? settingDef(name).default;
}

/** An integer setting; the default when unset or not a finite number. */
export function settingInt(name: SettingName, env: Env = process.env): number | undefined {
  const v = raw(name, env);
  const n = v === undefined ? NaN : Number(v);
  if (Number.isFinite(n)) return n;
  const d = settingDef(name).default;
  return d === undefined ? undefined : Number(d);
}

const TRUE = new Set(['1', 'true', 'yes', 'on']);

/** A boolean setting: 1, true, yes or on (any case). */
export function settingBool(name: SettingName, env: Env = process.env): boolean {
  const v = raw(name, env) ?? settingDef(name).default;
  return v !== undefined && TRUE.has(v.toLowerCase());
}

/** A comma-separated list setting (trimmed, empty entries dropped). */
export function settingList(name: SettingName, env: Env = process.env): string[] {
  return (raw(name, env) ?? settingDef(name).default ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Problems with the current values. `errors` stop startup; `warnings` are
 * logged. Messages name the setting, never its value.
 */
export function settingProblems(env: Env = process.env): { errors: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  for (const s of SETTINGS as readonly SettingDef[]) {
    const v = raw(s.name as SettingName, env);
    if (v === undefined) continue;
    const out = s.strict ? problems : warnings;
    if (s.kind === 'int') {
      const n = Number(v);
      if (!Number.isInteger(n)) out.push(`${s.name} must be an integer`);
      else if (s.min !== undefined && n < s.min) out.push(`${s.name} must be at least ${s.min}`);
    } else if (s.kind === 'enum' && s.values && !s.values.includes(v.toLowerCase())) {
      out.push(`${s.name} must be one of ${s.values.filter(Boolean).join(', ')}`);
    } else if (s.kind === 'url' && !s.secret) {
      try {
        const u = new URL(v);
        // L12: links in emails and Copy link must be web URLs
        if (s.name === 'MOCKORA_PUBLIC_URL' && u.protocol !== 'https:' && u.protocol !== 'http:') {
          out.push(`${s.name} must be an http(s) URL`);
        }
      } catch {
        out.push(`${s.name} must be a URL`);
      }
    }
  }
  const ttl = Number(raw('MOCKORA_INVITE_TTL_HOURS', env));
  if (Number.isInteger(ttl) && ttl > 720) problems.push('MOCKORA_INVITE_TTL_HOURS must be at most 720');
  const provider = emailProvider(env);
  if ((provider === 'resend' || provider === 'ses') && !settingStr('MOCKORA_EMAIL_FROM', env)) {
    problems.push(`MOCKORA_EMAIL_FROM is required when MOCKORA_EMAIL_PROVIDER=${provider}`);
  }
  if (provider === 'resend' && !raw('RESEND_API_KEY', env)) {
    problems.push('RESEND_API_KEY is required when MOCKORA_EMAIL_PROVIDER=resend');
  }
  if (provider === 'ses' && !sesRegion(env)) {
    problems.push('MOCKORA_SES_REGION or AWS_REGION is required when MOCKORA_EMAIL_PROVIDER=ses');
  }
  return { errors: problems, warnings };
}

export class SettingsError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration: ${problems.join('; ')}`);
  }
}

/** Startup check: throws SettingsError listing every error; returns the warnings. */
export function validateSettings(env: Env = process.env): string[] {
  const { errors, warnings } = settingProblems(env);
  if (errors.length) throw new SettingsError(errors);
  return warnings;
}

/**
 * What is configured, for the startup log. Secret settings show only
 * "set"; unset settings are left out.
 */
export function settingsSummary(env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of SETTINGS as readonly SettingDef[]) {
    const v = raw(s.name as SettingName, env);
    if (v === undefined) continue;
    out[s.name] = s.secret ? 'set' : v;
  }
  return out;
}

// ---- derived settings ----

export type EmailProviderName = 'log' | 'resend' | 'ses' | 'disabled';

export function emailProvider(env: Env = process.env): EmailProviderName {
  const v = (settingStr('MOCKORA_EMAIL_PROVIDER', env) ?? 'log').toLowerCase();
  return v === 'resend' || v === 'ses' || v === 'disabled' ? v : 'log';
}

export function sesRegion(env: Env = process.env): string | undefined {
  return settingStr('MOCKORA_SES_REGION', env) ?? settingStr('AWS_REGION', env);
}

/** Where Studio lives, for links in emails and Copy link (no trailing slash). */
export function publicUrl(env: Env = process.env): string {
  const v =
    settingStr('MOCKORA_PUBLIC_URL', env) ??
    settingStr('MOCKORA_WEB_ORIGIN', env) ??
    settingList('CORS_ORIGINS', env)[0] ??
    'http://127.0.0.1:3000';
  // L12: never build invite links on a non-web scheme (javascript:, file:, ...)
  if (!/^https?:\/\//i.test(v)) return 'http://127.0.0.1:3000';
  return v.replace(/\/+$/, '');
}

export function inviteTtlHours(env: Env = process.env): number {
  const n = settingInt('MOCKORA_INVITE_TTL_HOURS', env) ?? 168;
  return Math.min(Math.max(Math.floor(n), 1), 720);
}

export function authRequiredSetting(env: Env = process.env): boolean {
  return settingBool('MOCKORA_AUTH_REQUIRED', env) || Boolean(raw('MOCKORA_ADMIN_API_KEY', env));
}
