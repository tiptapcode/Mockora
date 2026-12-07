import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool } = pg;

let pool: pg.Pool | null = null;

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
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.PG_POOL_MAX ?? 20),
      idleTimeoutMillis: 30_000
    });
  }
  return pool;
}

async function ensureMigrationsTable(client: pg.PoolClient) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function migrate() {
  if (!databaseEnabled()) return;
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
  const attempts = Number(process.env.PG_MIGRATE_RETRIES ?? 30);
  let lastError: unknown;

  for (let i = 0; i < attempts; i++) {
    try {
      const client = await getPool().connect();
      try {
        await ensureMigrationsTable(client);
        const files = (await readdir(dir))
          .filter((f) => f.endsWith('.sql'))
          .sort();
        for (const file of files) {
          const id = file.replace(/\.sql$/, '');
          const exists = await client.query(
            `SELECT 1 FROM schema_migrations WHERE id = $1`,
            [id]
          );
          if (exists.rowCount && exists.rowCount > 0) continue;
          const sql = await readFile(path.join(dir, file), 'utf8');
          await client.query('BEGIN');
          try {
            await client.query(sql);
            await client.query(
              `INSERT INTO schema_migrations (id) VALUES ($1)`,
              [id]
            );
            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK');
            throw err;
          }
        }
        return;
      } finally {
        client.release();
      }
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 1000));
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
  }
}
