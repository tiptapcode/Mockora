import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isApiTokenScope, MOCKORA_API_VERSION, type ApiTokenScope } from '@mockora/shared';
import type { ApiKeyStore } from './api-keys.js';
import { log } from '../ops/logger.js';

export const DESKTOP_TOKEN_FILE = 'mcp-token.json';

/** Shape of `<data dir>/mcp-token.json`, read by `@mockora/mcp` (M6). */
export type DesktopTokenFile = {
  version: 1;
  token: string;
  apiUrl: string;
  scopes: ApiTokenScope[];
  /** Install identity: a new install (app version) rotates the token. */
  install: string;
  createdAt: string;
};

/**
 * Default scopes for the desktop token: everything but `destructive`
 * (plugin rule: never hold destructive by default). MOCKORA_DESKTOP_MCP_SCOPES
 * can narrow them; L8: it can never grant `destructive` (dropped with a warning).
 */
export function desktopScopes(): ApiTokenScope[] {
  const raw = process.env.MOCKORA_DESKTOP_MCP_SCOPES?.trim();
  if (!raw) return ['read', 'write', 'traffic'];
  const asked = raw.split(',').map((s) => s.trim()).filter(isApiTokenScope);
  if (asked.includes('destructive')) {
    log.warn('desktop_token.destructive_ignored', { reason: 'MOCKORA_DESKTOP_MCP_SCOPES cannot grant destructive' });
  }
  const list = asked.filter((s) => s !== 'destructive');
  return list.length ? [...new Set(list)] : ['read'];
}

async function readExisting(file: string): Promise<DesktopTokenFile | null> {
  try {
    const st = await stat(file);
    // A file others can read is never reused (M-T11)
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) return null;
    const parsed = JSON.parse(await readFile(file, 'utf8')) as DesktopTokenFile;
    return parsed?.version === 1 && typeof parsed.token === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * M6 / §8: in desktop mode the API writes a per-install local token (0600)
 * that the stdio MCP server reads. The same install reuses it across
 * restarts; a new install (different MOCKORA_APP_VERSION) rotates it.
 */
export async function ensureDesktopToken(
  keys: ApiKeyStore,
  opts: { dataDir: string; port: number; install?: string }
): Promise<string> {
  const file = path.join(opts.dataDir, DESKTOP_TOKEN_FILE);
  const install = opts.install || process.env.MOCKORA_APP_VERSION || `api-${MOCKORA_API_VERSION}`;
  const scopes = desktopScopes();
  const apiUrl = `http://127.0.0.1:${opts.port}`;
  const existing = await readExisting(file);
  const reuse =
    existing &&
    existing.install === install &&
    existing.apiUrl === apiUrl &&
    existing.scopes.join(',') === scopes.join(',');
  const token = reuse ? existing.token : `mkt_${randomBytes(24).toString('base64url')}`;
  await keys.create({
    name: 'desktop-mcp',
    role: 'admin',
    kind: 'desktop',
    scopes,
    createdBy: 'desktop',
    rawKey: token
  });
  if (!reuse) {
    const doc: DesktopTokenFile = {
      version: 1,
      token,
      apiUrl,
      scopes,
      install,
      createdAt: new Date().toISOString()
    };
    await mkdir(opts.dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  }
  log.info('desktop_token.ready', { file, rotated: !reuse, scopes });
  return file;
}
