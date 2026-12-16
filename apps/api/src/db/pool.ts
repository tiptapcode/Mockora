import { createHash } from 'node:crypto';
import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool } = pg;

let pool: pg.Pool | null = null;
let poolUrl: string | null = null;

/** Desktop / local Electron always uses file storage — never Postgres. */
export function isDesktopMode() {
  const mode = (process.env.MOCKORA_MODE || '').toLowerCase();
  return mode === 'desktop' || mode === 'local';
}

export function databaseEnabled() {
  if (isDesktopMode()) return false;
  return Boolean(process.env.DATABASE_URL);
}

export function getPool() {
  if (!databaseEnabled()) {
    throw new Error('DATABASE_URL is not set');
  }
  const url = process.env.DATABASE_URL!;
  // Tests swap DATABASE_URL between throwaway databases; rebuild when it changes.
  if (pool && poolUrl !== url) {
    void pool.end().catch(() => undefined);
    pool = null;
    poolUrl = null;
  }
  if (!pool) {
    pool = new Pool({
      connectionString: url,
      max: Number(process.env.PG_POOL_MAX ?? 20),
      idleTimeoutMillis: 30_000
    });
    poolUrl = url;
  }
  return pool;
}

/** Session lock so two API processes cannot apply the same migration. */
const MIGRATE_LOCK_KEY = 641814016;

/** An applied migration file no longer matches the checksum recorded at apply time. */
export class MigrationDriftError extends Error {
  constructor(id: string) {
    super(`Migration ${id} changed after it was applied`);
    this.name = 'MigrationDriftError';
  }
}

/**
 * Split a SQL script into statements. Dollar-quoted bodies and string
 * literals stay intact. A file marked `-- mockora:nontransactional`, or any
 * file that uses CREATE/DROP INDEX CONCURRENTLY, is executed one statement
 * at a time outside a transaction.
 */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let i = 0;
  let dollar = '';
  while (i < sql.length) {
    if (!dollar && sql.startsWith('--', i)) {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }
    const c = sql[i]!;
    if (!dollar && c === "'") {
      buf += c;
      i++;
      while (i < sql.length) {
        buf += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            buf += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (!dollar && c === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (m) {
        dollar = m[0];
        buf += dollar;
        i += dollar.length;
        continue;
      }
    }
    if (dollar && sql.startsWith(dollar, i)) {
      buf += dollar;
      i += dollar.length;
      dollar = '';
      continue;
    }
    if (!dollar && c === ';') {
      const stmt = buf.trim();
      if (stmt) out.push(stmt);
      buf = '';
      i++;
      continue;
    }
    buf += c;
    i++;
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

function migrationChecksum(sql: string) {
  return createHash('sha256').update(sql).digest('hex');
}

function runsOutsideTransaction(sql: string) {
  if (sql.includes('mockora:nontransactional')) return true;
  const code = sql.replace(/--[^\n]*/g, '');
  return /\bCONCURRENTLY\b/.test(code);
}

async function ensureMigrationsTable(client: pg.PoolClient) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`);
}

async function applyMigration(client: pg.PoolClient, id: string, sql: string, checksum: string) {
  if (runsOutsideTransaction(sql)) {
    for (const stmt of splitSql(sql)) await client.query(stmt);
    await client.query(`INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)`, [id, checksum]);
    return;
  }
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query(`INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)`, [id, checksum]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

export async function migrate() {
  if (!databaseEnabled()) return;
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
  const attempts = Number(process.env.PG_MIGRATE_RETRIES ?? 30);
  let lastError: unknown;

  for (let i = 0; i < attempts; i++) {
    let client: pg.PoolClient | undefined;
    try {
      client = await getPool().connect();
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATE_LOCK_KEY]);
      try {
        await ensureMigrationsTable(client);
        const files = (await readdir(dir))
          .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
          .sort();
        for (const file of files) {
          const id = file.replace(/\.sql$/, '');
          const sql = await readFile(path.join(dir, file), 'utf8');
          const checksum = migrationChecksum(sql);
          const exists = await client.query<{ checksum: string | null }>(
            `SELECT checksum FROM schema_migrations WHERE id = $1`,
            [id]
          );
          if (exists.rowCount && exists.rowCount > 0) {
            const stored = exists.rows[0]?.checksum;
            if (stored && stored !== checksum) throw new MigrationDriftError(id);
            if (!stored) {
              await client.query(
                `UPDATE schema_migrations SET checksum = $2 WHERE id = $1 AND checksum IS NULL`,
                [id, checksum]
              );
            }
            continue;
          }
          await applyMigration(client, id, sql, checksum);
        }
        return;
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATE_LOCK_KEY]).catch(() => undefined);
      }
    } catch (err) {
      if (err instanceof MigrationDriftError) throw err;
      lastError = err;
      await new Promise((r) => setTimeout(r, 1000));
    } finally {
      client?.release();
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('PostgreSQL migrate failed');
}

export async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
    poolUrl = null;
  }
}
