/**
 * DE-1: errors with a deliberate status, and the central mapping of database
 * errors to client errors. A data-entry problem is never a 500.
 */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
    readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'HttpError';
  }

  body() {
    return { error: this.message, reason: this.reason, ...this.extra };
  }
}

/** 400 validation_failed naming the field. */
export function validationError(field: string, message: string, extra: Record<string, unknown> = {}) {
  return new HttpError(400, 'validation_failed', message, { field, ...extra });
}

/** 409 for a value that must be unique. */
export function conflictError(reason: string, field: string, message: string) {
  return new HttpError(409, reason, message, { field });
}

/** Unique constraints we know, by name: the reason and the field the form shows it on. */
const UNIQUE_CONSTRAINTS: Record<string, { reason: string; field: string; message: string }> = {
  workspaces_organization_id_slug_key: {
    reason: 'workspace_exists',
    field: 'name',
    message: 'A workspace with this name already exists in this organization'
  },
  organizations_slug_key: {
    reason: 'organization_exists',
    field: 'name',
    message: 'An organization with this name already exists'
  },
  workspaces_org_name_key_idx: {
    reason: 'workspace_exists',
    field: 'name',
    message: 'A workspace with this name already exists in this organization'
  },
  organizations_name_key_idx: {
    reason: 'organization_exists',
    field: 'name',
    message: 'An organization with this name already exists'
  },
  environments_pkey: { reason: 'env_exists', field: 'id', message: 'An environment with this id already exists' },
  idx_environments_port: {
    reason: 'port_in_use',
    field: 'port',
    message: 'Another environment is already using this port'
  },
  idx_invitations_open: {
    reason: 'invitation_exists',
    field: 'email',
    message: 'This person already has an open invitation for this resource'
  },
  idx_invitations_open_ci: {
    reason: 'invitation_exists',
    field: 'email',
    message: 'This person already has an open invitation for this resource'
  }
};

type PgLike = { code?: unknown; constraint?: unknown; detail?: unknown; column?: unknown; table?: unknown };

function pgError(err: unknown): (PgLike & { code: string }) | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as PgLike).code;
  // SQLSTATE: five characters, digits and capitals
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? (err as PgLike & { code: string }) : null;
}

function keyColumn(detail: unknown): string | null {
  const m = typeof detail === 'string' ? /Key \(([^)]+)\)=/.exec(detail) : null;
  if (!m) return null;
  const cols = m[1]!.split(',').map((c) => c.trim());
  const last = cols[cols.length - 1]!;
  return last === 'slug' ? 'name' : last.replace(/_id$/, 'Id').replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** True for errors worth retrying the whole transaction (serialization failure, deadlock). */
export function isRetryableDbError(err: unknown): boolean {
  const e = pgError(err);
  return Boolean(e && (e.code === '40001' || e.code === '40P01'));
}

/**
 * Postgres error -> client error, or null when it is not a data-entry problem.
 * 23505 unique -> 409 (known constraint reason, else `conflict`) with the field;
 * 23503 foreign key -> 400 invalid_reference (insert/update) or 409 in_use (delete);
 * 23502 not null, 23514 check and class 22 (bad value) -> 400 validation_failed;
 * 40001 / 40P01 still failing after retries -> 503 retry_later.
 */
export function mapDatabaseError(err: unknown): HttpError | null {
  const e = pgError(err);
  if (!e) return null;
  const constraint = typeof e.constraint === 'string' ? e.constraint : '';
  if (e.code === '23505') {
    const known = UNIQUE_CONSTRAINTS[constraint];
    if (known) return conflictError(known.reason, known.field, known.message);
    const field = keyColumn(e.detail) ?? 'id';
    return conflictError('conflict', field, `A record with this ${field} already exists`);
  }
  if (e.code === '23503') {
    const field = keyColumn(e.detail) ?? 'id';
    if (typeof e.detail === 'string' && /still referenced/.test(e.detail)) {
      return new HttpError(409, 'in_use', 'This record is still used by another record', { field });
    }
    return new HttpError(400, 'invalid_reference', `${field} does not name an existing record`, { field });
  }
  if (e.code === '23502') {
    const field = typeof e.column === 'string' ? e.column : 'unknown';
    return validationError(field, `${field} is required`);
  }
  if (e.code === '23514') return validationError(constraint || 'unknown', 'A value is out of the allowed range');
  if (e.code.startsWith('22')) {
    const message =
      e.code === '22P02' ? 'A value has the wrong format (for example an id that is not a UUID)' : e.code === '22001' ? 'A value is too long' : 'A value is not valid';
    return validationError(typeof e.column === 'string' ? e.column : 'unknown', message, { sqlstate: e.code });
  }
  if (isRetryableDbError(err)) {
    return new HttpError(503, 'retry_later', 'The database was busy; try again', { retryAfterSeconds: 1 });
  }
  return null;
}

/** Run `fn` again (up to `attempts` times) on a serialization failure or deadlock. */
export async function withDbRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !isRetryableDbError(err)) throw err;
      await new Promise((r) => setTimeout(r, 15 * i + Math.floor(Math.random() * 15)));
    }
  }
}
