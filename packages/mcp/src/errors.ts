/** §7: every tool error is `{ error: { code, message, details } }`. */
export type ErrorCode =
  | 'unauthorized'
  | 'forbidden_scope'
  | 'confirm_required'
  | 'version_conflict'
  | 'version_required'
  | 'egress_denied'
  | 'not_found'
  | 'validation_failed'
  | 'api_unreachable'
  | 'api_version_unsupported'
  | 'rate_limited'
  // MV-3: §14 reasons passed through as their own code
  | 'journal_epoch_changed'
  | 'mock_not_running'
  | 'invalid_verify_request'
  // N2: a near-miss of the [redacted] marker (case or spacing) is refused
  | 'redacted_literal_not_allowed'
  | 'failover_in_progress'
  | 'conflict'
  // a tool that refuses on purpose and says where to do it instead
  | 'rotate_in_studio'
  | 'api_error';

export class McpToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'McpToolError';
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

/** MV-3: API reasons that become the error code unchanged. */
const PASS_THROUGH = new Set<ErrorCode>([
  'journal_epoch_changed',
  'mock_not_running',
  'invalid_verify_request',
  'failover_in_progress',
  'forbidden_scope',
  'rate_limited',
  'egress_denied',
  'validation_failed'
]);

/** Body fields never copied into error details (large or sensitive). */
const DROP = new Set(['error', 'reason', 'environment', 'hint', 'token', 'secret']);

function retryAfter(headers: Headers | undefined): number | undefined {
  const v = headers?.get('retry-after');
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Map a non-2xx API response to the §7 shape. */
export function fromApiResponse(status: number, body: unknown, headers?: Headers): McpToolError {
  const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const reason = typeof obj.reason === 'string' ? obj.reason : undefined;
  const apiMessage =
    typeof obj.error === 'string'
      ? obj.error
      : typeof body === 'string' && body.trim()
        ? body.trim().slice(0, 300)
        : `Mockora API returned ${status}`;
  const details: Record<string, unknown> = { status };
  if (reason) details.reason = reason;
  for (const [k, v] of Object.entries(obj)) if (!DROP.has(k)) details[k] = v;
  const wait = retryAfter(headers);
  if (wait !== undefined) details.retryAfter = wait;

  if (reason && PASS_THROUGH.has(reason as ErrorCode)) {
    return new McpToolError(reason as ErrorCode, apiMessage, details);
  }
  switch (status) {
    case 401:
      return new McpToolError('unauthorized', 'The Mockora token is missing, expired or revoked', details);
    case 403:
      return new McpToolError('forbidden_scope', apiMessage, details);
    case 404:
      return new McpToolError('not_found', apiMessage, details);
    case 412: {
      // M5: no retry, no merge; hand back the version to re-read from
      const currentVersion = typeof obj.version === 'number' ? obj.version : undefined;
      delete details.version;
      return new McpToolError(
        'version_conflict',
        'The environment changed since you read it. Re-read it, re-apply your change and retry with the new version.',
        { ...details, currentVersion }
      );
    }
    case 428: {
      const currentVersion = typeof obj.version === 'number' ? obj.version : undefined;
      delete details.version;
      return new McpToolError('version_required', 'This write needs expectedVersion (read the environment first).', {
        ...details,
        currentVersion
      });
    }
    case 429:
      return new McpToolError('rate_limited', apiMessage, details);
    case 400:
    case 413:
    case 422:
      return new McpToolError('validation_failed', apiMessage, details);
    case 409:
      return new McpToolError(reason ? (reason as ErrorCode) : 'conflict', apiMessage, details);
    case 503:
      return new McpToolError(reason ? (reason as ErrorCode) : 'api_error', apiMessage, details);
    default:
      return new McpToolError('api_error', apiMessage, details);
  }
}

export function toToolError(err: unknown): McpToolError {
  if (err instanceof McpToolError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new McpToolError('api_error', message);
}
