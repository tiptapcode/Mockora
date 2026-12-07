import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpToolError } from './errors.js';

/** The desktop app's API port (apps/desktop: MOCKORA_API_PORT, default 4000). */
export const DEFAULT_DESKTOP_PORT = 4000;
export const TOKEN_FILE_NAME = 'mcp-token.json';

export type TokenSource = 'env' | 'file' | 'none';

export type Config = {
  apiUrl: string;
  token: string | null;
  tokenSource: TokenSource;
  tokenFile: string | null;
  /** H2: token files to (re)try on each call while there is no token. */
  tokenFiles: string[];
  /** Why there is no token yet (missing or unsafe file); retried lazily (H2). */
  tokenProblem: McpToolError | null;
  /** A configuration error no retry can fix (L7 / D9 / D11); every call returns it. */
  configProblem: McpToolError | null;
  workspace: string | null;
  /** Loopback API: errors say "Start Mockora desktop"; the token file may be sent. */
  local: boolean;
};

/** M6: where the desktop app keeps its data dir (Electron userData/data, productName Mockora). */
export function defaultTokenFiles(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): string[] {
  const files: string[] = [];
  if (env.MOCKORA_DATA_DIR) files.push(path.join(env.MOCKORA_DATA_DIR, TOKEN_FILE_NAME));
  if (platform === 'darwin') {
    files.push(path.join(home, 'Library', 'Application Support', 'Mockora', 'data', TOKEN_FILE_NAME));
  } else if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    files.push(path.join(appData, 'Mockora', 'data', TOKEN_FILE_NAME));
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
    files.push(path.join(xdg, 'Mockora', 'data', TOKEN_FILE_NAME));
  }
  return files;
}

type TokenFileDoc = { version?: number; token?: unknown; apiUrl?: unknown };

/**
 * M-T11: read the desktop token file. Refuses a file that group or others can
 * read (POSIX), and says exactly how to fix it. Read-only: the MCP server
 * never writes to the data dir (M6 / M-T12).
 */
export async function readTokenFile(file: string): Promise<{ token: string; apiUrl?: string }> {
  const st = await stat(file);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new McpToolError(
      'unauthorized',
      `The Mockora token file ${file} is readable by other users, so it was not used. Run: chmod 600 "${file}" (or restart Mockora desktop to rewrite it).`,
      { reason: 'token_file_insecure', file, mode: (st.mode & 0o777).toString(8) }
    );
  }
  let doc: TokenFileDoc;
  try {
    doc = JSON.parse(await readFile(file, 'utf8')) as TokenFileDoc;
  } catch {
    throw new McpToolError('unauthorized', `The Mockora token file ${file} is not valid JSON. Restart Mockora desktop to rewrite it.`, {
      reason: 'token_file_invalid',
      file
    });
  }
  if (typeof doc.token !== 'string' || !doc.token) {
    throw new McpToolError('unauthorized', `The Mockora token file ${file} has no token. Restart Mockora desktop to rewrite it.`, {
      reason: 'token_file_invalid',
      file
    });
  }
  return { token: doc.token, apiUrl: typeof doc.apiUrl === 'string' ? doc.apiUrl : undefined };
}

async function exists(file: string) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function normalizeUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new McpToolError('validation_failed', `MOCKORA_API_URL is not a valid URL: ${raw}`, { reason: 'invalid_api_url' });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new McpToolError('validation_failed', `MOCKORA_API_URL must be http or https: ${raw}`, { reason: 'invalid_api_url' });
  }
  return u.toString().replace(/\/+$/, '');
}

export function isLoopback(url: string) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/** L7: an editor that did not resolve `${env:NAME}` passes the text through. */
const PLACEHOLDER = /\$\{[^}]*\}/; // an unresolved ${env:...} (or any ${...}) left by the MCP host

const DESKTOP_HINT = 'Start the Mockora desktop app (it writes the token file), then try again.';

/**
 * M6 / H2: look for the desktop token file. Returns the token or why there
 * is none. Called at startup and again on every tool call while there is no
 * token, so starting the desktop app later just works.
 */
export async function findTokenFile(
  candidates: string[],
  explicit: boolean
): Promise<{ token: string; file: string; apiUrl?: string } | { problem: McpToolError; file: string | null }> {
  for (const file of candidates) {
    if (!(await exists(file))) continue;
    try {
      const doc = await readTokenFile(file);
      return { token: doc.token, file, apiUrl: doc.apiUrl };
    } catch (err) {
      return { problem: err instanceof McpToolError ? err : new McpToolError('unauthorized', String(err)), file };
    }
  }
  return {
    file: null,
    problem: new McpToolError(
      'unauthorized',
      explicit
        ? `No Mockora token file at ${candidates[0]}. ${DESKTOP_HINT}`
        : `No Mockora token. ${DESKTOP_HINT}`,
      { reason: 'token_missing', looked: candidates, hint: 'Start Mockora desktop' }
    )
  };
}

/**
 * §3: MOCKORA_API_URL, MOCKORA_TOKEN (else the desktop token file),
 * MOCKORA_WORKSPACE.
 * - D11: the token file is only ever sent to a loopback API; any other
 *   MOCKORA_API_URL must be https and needs MOCKORA_TOKEN.
 * - L7: an empty or unresolved `${env:...}` value is a clear error.
 * - D9: legacy mkr_ API keys are refused (use a personal MCP token).
 */
export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<Config> {
  const workspace = env.MOCKORA_WORKSPACE?.trim() || null;
  let configProblem: McpToolError | null = null;
  const problem = (err: McpToolError) => {
    configProblem ??= err;
  };

  const urlRaw = env.MOCKORA_API_URL?.trim() || '';
  let explicitUrl: string | null = null;
  if (urlRaw && PLACEHOLDER.test(urlRaw)) {
    problem(
      new McpToolError(
        'validation_failed',
        'MOCKORA_API_URL is the literal text "${env:...}": the variable is not set where Cursor runs. Set it, or remove MOCKORA_API_URL from the MCP config to use Mockora desktop.',
        { reason: 'config_placeholder', variable: 'MOCKORA_API_URL' }
      )
    );
  } else if (urlRaw) {
    try {
      explicitUrl = normalizeUrl(urlRaw);
    } catch (err) {
      problem(err as McpToolError);
    }
  }
  const remote = explicitUrl !== null && !isLoopback(explicitUrl);
  if (remote && new URL(explicitUrl!).protocol !== 'https:') {
    problem(
      new McpToolError('validation_failed', `MOCKORA_API_URL must use https for a non-loopback host (got ${explicitUrl}); tokens are never sent over plain http off this machine.`, {
        reason: 'insecure_api_url'
      })
    );
  }

  const rawToken = env.MOCKORA_TOKEN;
  const envToken = rawToken?.trim() || '';
  let token: string | null = null;
  let tokenSource: TokenSource = 'none';
  let tokenFile: string | null = null;
  let tokenProblem: McpToolError | null = null;
  let fileApiUrl: string | undefined;
  const explicitFile = env.MOCKORA_TOKEN_FILE?.trim();
  const tokenFiles = remote ? [] : explicitFile ? [explicitFile] : defaultTokenFiles(env);

  if (envToken && PLACEHOLDER.test(envToken)) {
    problem(
      new McpToolError(
        'unauthorized',
        'MOCKORA_TOKEN is the literal text "${env:MOCKORA_TOKEN}": the variable is not set where Cursor runs. For a Mockora server, export MOCKORA_TOKEN (a token from Studio → API tokens) and restart Cursor; for Mockora desktop, remove MOCKORA_TOKEN from the MCP config.',
        { reason: 'config_placeholder', variable: 'MOCKORA_TOKEN' }
      )
    );
  } else if (envToken.startsWith('mkr_')) {
    problem(
      new McpToolError(
        'unauthorized',
        'MOCKORA_TOKEN is a legacy Mockora API key (mkr_…). The MCP server only accepts personal MCP tokens (mkt_…): create one in Studio → API tokens.',
        { reason: 'legacy_key_not_supported', status: 401 }
      )
    );
  } else if (envToken) {
    token = envToken;
    tokenSource = 'env';
  } else if (remote) {
    // D11: never fall back to the desktop token file for a remote API
    problem(
      new McpToolError(
        'unauthorized',
        `MOCKORA_TOKEN must be set for a Mockora server (${explicitUrl}). Create a token in Studio → API tokens and export MOCKORA_TOKEN.`,
        { reason: 'token_missing', variable: 'MOCKORA_TOKEN' }
      )
    );
  } else {
    const found = await findTokenFile(tokenFiles, Boolean(explicitFile));
    if ('token' in found) {
      token = found.token;
      tokenSource = 'file';
      tokenFile = found.file;
      // D11: a file's apiUrl is only trusted when it is loopback
      fileApiUrl = found.apiUrl && isLoopback(found.apiUrl) ? found.apiUrl : undefined;
    } else {
      tokenFile = found.file;
      tokenProblem = found.problem;
    }
  }

  let apiUrl = explicitUrl ?? `http://127.0.0.1:${DEFAULT_DESKTOP_PORT}`;
  if (!explicitUrl && fileApiUrl) {
    try {
      apiUrl = normalizeUrl(fileApiUrl);
    } catch {
      /* keep the default */
    }
  }
  return {
    apiUrl,
    token,
    tokenSource,
    tokenFile,
    tokenFiles,
    tokenProblem,
    configProblem,
    workspace,
    local: isLoopback(apiUrl)
  };
}
