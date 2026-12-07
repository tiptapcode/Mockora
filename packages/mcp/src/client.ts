import { findTokenFile, isLoopback, readTokenFile, type Config } from './config.js';
import { fromApiResponse, McpToolError } from './errors.js';
import { MCP_VERSION, SUPPORTED_API_MAJOR } from './version.js';

export type Query = Record<string, string | number | boolean | undefined | null>;

export type RequestOptions = {
  body?: unknown;
  /** M5: the version the caller read; sent as If-Match. */
  ifMatch?: number;
  query?: Query;
  /** Expect text (e.g. the OpenAPI export) instead of JSON. */
  text?: boolean;
  /** N3: public endpoint (health): never send Authorization. */
  anonymous?: boolean;
};

export type ApiResponse<T> = { status: number; body: T; headers: Headers };

export type Health = {
  apiVersion?: string;
  runtime?: 'desktop' | 'server';
  mode?: string;
  authRequired?: boolean;
  status?: string;
};

export type AuthStatus = {
  authRequired: boolean;
  role: string | null;
  effectiveRole: string | null;
  token: {
    id: string;
    name: string;
    kind?: string;
    scopes: string[];
    workspaceId: string | null;
    expiresAt: string | null;
  } | null;
};

/**
 * The only way the MCP server talks to Mockora: HTTP to the API, the same
 * endpoints Studio uses (S-1: authorization stays server-side). Writes are
 * never retried (M5); the token never appears in an error (S-6).
 */
export class MockoraClient {
  private compat: Promise<Health> | null = null;
  private status: AuthStatus | null = null;

  constructor(
    readonly config: Config,
    private fetchImpl: typeof fetch = fetch
  ) {}

  /** S-6: remove the token from any text that might be shown. */
  scrub(text: string): string {
    const t = this.config.token;
    return t ? text.split(t).join('[redacted]') : text;
  }

  private unreachable(cause: unknown): McpToolError {
    const detail = cause instanceof Error ? (cause.cause instanceof Error ? cause.cause.message : cause.message) : String(cause);
    return new McpToolError(
      'api_unreachable',
      this.config.local
        ? `Can't reach Mockora at ${this.config.apiUrl}. Start Mockora desktop, then try again.`
        : `Can't reach the Mockora API at ${this.config.apiUrl}. Check MOCKORA_API_URL and that the server is up.`,
      { apiUrl: this.config.apiUrl, cause: this.scrub(detail), ...(this.config.local ? { hint: 'Start Mockora desktop' } : {}) }
    );
  }

  private async send(method: string, path: string, opts: RequestOptions, tool?: string): Promise<Response> {
    // N3 / N7: a bad configuration never reaches the network
    if (this.config.configProblem) throw this.config.configProblem;
    const url = new URL(this.config.apiUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      accept: opts.text ? 'text/plain, application/yaml, */*' : 'application/json',
      'user-agent': `mockora-mcp/${MCP_VERSION}`
    };
    // D11: a token from the desktop file never leaves this machine
    const fileTokenOffBox = this.config.tokenSource === 'file' && !isLoopback(this.config.apiUrl);
    if (this.config.token && !fileTokenOffBox && !opts.anonymous) headers.authorization = `Bearer ${this.config.token}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.ifMatch !== undefined) headers['if-match'] = `"${opts.ifMatch}"`;
    if (tool) headers['x-mockora-tool'] = tool; // S-5: audit rows name the tool
    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000)
      });
    } catch (err) {
      throw this.unreachable(err);
    }
  }

  /** A desktop restart after a reinstall rotates the token file: re-read it once on 401. */
  private async reloadToken(): Promise<boolean> {
    if (this.config.tokenSource !== 'file' || !this.config.tokenFile || !this.config.local) return false;
    try {
      const { token } = await readTokenFile(this.config.tokenFile);
      if (token === this.config.token) return false;
      this.config.token = token;
      this.status = null;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * H2: no token yet (desktop not started when the MCP server started)? Look
   * for the token file again on every call. D11: only for a loopback API.
   */
  private async ensureToken() {
    if (this.config.configProblem) throw this.config.configProblem;
    if (this.config.token) return;
    if (this.config.tokenSource !== 'env' && this.config.local && this.config.tokenFiles.length) {
      const found = await findTokenFile(this.config.tokenFiles, this.config.tokenFiles.length === 1);
      if ('token' in found) {
        this.config.token = found.token;
        this.config.tokenSource = 'file';
        this.config.tokenFile = found.file;
        this.config.tokenProblem = null;
        this.status = null;
        return;
      }
      this.config.tokenProblem = found.problem;
    }
    if (this.config.tokenProblem) throw await this.modeAware(this.config.tokenProblem);
  }

  /**
   * N8: "no token" says what to do for the mode actually running: start the
   * desktop app, or set MOCKORA_TOKEN for a server. Asks the public health
   * endpoint (no Authorization) which one is listening.
   */
  async modeAware(problem: McpToolError): Promise<McpToolError> {
    if (problem.details.reason !== 'token_missing') return problem;
    let runtime: Health['runtime'] | undefined;
    try {
      runtime = (await this.ensureCompatible()).runtime;
    } catch {
      runtime = undefined; // nothing answering: on this machine that is a stopped desktop app
    }
    if (runtime === 'server') {
      return new McpToolError(
        'unauthorized',
        `No Mockora token. ${this.config.apiUrl} is a Mockora server: create a token in Studio → API tokens, set MOCKORA_TOKEN in the MCP config, and restart Cursor.`,
        { reason: 'token_missing', runtime: 'server', variable: 'MOCKORA_TOKEN' }
      );
    }
    return new McpToolError(
      'unauthorized',
      runtime === 'desktop'
        ? 'No Mockora token file yet. Restart the Mockora desktop app (it writes the token file), then try again.'
        : 'No Mockora token. Start the Mockora desktop app (it writes the token file), then try again.',
      { reason: 'token_missing', runtime: runtime ?? 'desktop', looked: problem.details.looked, hint: 'Start Mockora desktop' }
    );
  }

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}, tool?: string): Promise<ApiResponse<T>> {
    await this.ensureToken();
    let res = await this.send(method, path, opts, tool);
    if (res.status === 401 && (await this.reloadToken())) {
      // rejected before it ran (401), so sending again cannot double-apply
      res = await this.send(method, path, opts, tool);
    }
    const text = await res.text();
    let body: unknown = text;
    if (!opts.text && text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!res.ok) {
      const err = fromApiResponse(res.status, typeof body === 'string' ? this.scrub(body) : body, res.headers);
      if (res.status === 401 && this.config.tokenSource === 'file' && this.config.local) {
        throw new McpToolError(
          err.code,
          'Mockora desktop rejected the token in its token file (it may have been reinstalled). Restart the Mockora desktop app, then try again.',
          { ...(JSON.parse(this.scrub(JSON.stringify(err.details))) as Record<string, unknown>), hint: 'Start Mockora desktop' }
        );
      }
      throw new McpToolError(err.code, this.scrub(err.message), JSON.parse(this.scrub(JSON.stringify(err.details))));
    }
    return { status: res.status, body: (res.status === 204 ? null : body) as T, headers: res.headers };
  }

  /** Bound to one tool so every call carries X-Mockora-Tool. */
  forTool(tool: string) {
    return {
      get: <T = unknown>(path: string, opts?: RequestOptions) => this.request<T>('GET', path, opts, tool),
      post: <T = unknown>(path: string, opts?: RequestOptions) => this.request<T>('POST', path, opts, tool),
      put: <T = unknown>(path: string, opts?: RequestOptions) => this.request<T>('PUT', path, opts, tool),
      del: <T = unknown>(path: string, opts?: RequestOptions) => this.request<T>('DELETE', path, opts, tool)
    };
  }

  /** §3 / M-T21: the API must speak contract major 1. Cached once it succeeds. */
  ensureCompatible(): Promise<Health> {
    // N3 / N7: report the configuration error, not a connection error
    if (this.config.configProblem) return Promise.reject(this.config.configProblem);
    if (!this.compat) {
      this.compat = this.checkHealth().catch((err) => {
        this.compat = null; // a stopped desktop may come up later
        throw err;
      });
    }
    return this.compat;
  }

  async checkHealth(): Promise<Health> {
    // N3: health is public; the token never rides along
    const res = await this.send('GET', '/api/health', { anonymous: true });
    let body: Health = {};
    try {
      body = (await res.json()) as Health;
    } catch {
      throw new McpToolError('api_version_unsupported', `${this.config.apiUrl} did not answer like a Mockora API (/api/health)`, {
        status: res.status
      });
    }
    const version = body.apiVersion;
    const major = version ? Number(version.split('.')[0]) : NaN;
    if (major !== SUPPORTED_API_MAJOR) {
      throw new McpToolError(
        'api_version_unsupported',
        `Mockora API ${version ?? '(no apiVersion: older than 1.0)'} is not supported by @mockora/mcp ${MCP_VERSION}, which needs API ${SUPPORTED_API_MAJOR}.x. Update Mockora or use a matching @mockora/mcp major.`,
        { apiVersion: version ?? null, supported: `${SUPPORTED_API_MAJOR}.x` }
      );
    }
    return body;
  }

  async authStatus(): Promise<AuthStatus> {
    if (!this.status) this.status = (await this.request<AuthStatus>('GET', '/api/auth/status')).body;
    return this.status;
  }

  /** Default workspace: MOCKORA_WORKSPACE, else the token's workspace. */
  async defaultWorkspace(): Promise<string | undefined> {
    if (this.config.workspace) return this.config.workspace;
    try {
      return (await this.authStatus()).token?.workspaceId ?? undefined;
    } catch {
      return undefined;
    }
  }
}
