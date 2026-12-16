import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AuditEntry } from '@mockora/shared';
import { settingInt } from '../config.js';
import { databaseEnabled, getPool } from '../db/pool.js';
import { log } from '../ops/logger.js';

const KEEP = 2000;
/** L5: the JSONL file rotates at 10 MB; 5 rotated files are kept (.1 newest). */
export const AUDIT_ROTATE_BYTES = 10 * 1024 * 1024;
export const AUDIT_ROTATE_KEEP = 5;

/**
 * S-5 / M-T16: audit rows for writes made with scoped (MCP) tokens.
 * Postgres `mcp_audit` in server mode; otherwise an append-only JSONL file
 * in the data dir plus an in-memory tail for the Studio audit view.
 *
 * L5: `tool` is client-reported (the X-Mockora-Tool header); method, path,
 * token and status are what the API saw. The JSONL file rotates at 10 MB.
 */
export class AuditLog {
  private recent: AuditEntry[] = [];
  private file: string | null = null;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    private rotateBytes = AUDIT_ROTATE_BYTES,
    private rotateKeep = AUDIT_ROTATE_KEEP
  ) {}

  /** Shift mcp-audit.jsonl → .1 → … → .N (oldest dropped) once it is too big. */
  private async rotateIfNeeded(file: string) {
    let size = 0;
    try {
      size = (await stat(file)).size;
    } catch {
      return;
    }
    if (size < this.rotateBytes) return;
    await rm(`${file}.${this.rotateKeep}`, { force: true });
    for (let i = this.rotateKeep - 1; i >= 1; i--) {
      await rename(`${file}.${i}`, `${file}.${i + 1}`).catch(() => undefined);
    }
    await rename(file, `${file}.1`);
  }

  async init(dataDir: string | null) {
    if (databaseEnabled()) {
      const days = settingInt('MOCKORA_AUDIT_RETENTION_DAYS') ?? 90;
      if (days > 0) {
        await getPool()
          .query(`SELECT mockora_prune_audit($1)`, [days])
          .catch((err) => {
            log.warn('audit.prune_failed', { error: err instanceof Error ? err.message : String(err) });
          });
      }
      return;
    }
    if (!dataDir) return;
    this.file = path.join(dataDir, 'mcp-audit.jsonl');
    try {
      const text = await readFile(this.file, 'utf8');
      const lines = text.split('\n').filter(Boolean).slice(-KEEP);
      this.recent = lines.flatMap((l) => {
        try {
          return [JSON.parse(l) as AuditEntry];
        } catch {
          return [];
        }
      });
    } catch {
      /* first run: no file yet */
    }
  }

  async record(entry: Omit<AuditEntry, 'id' | 'at'>) {
    const row: AuditEntry = { id: crypto.randomUUID(), at: new Date().toISOString(), ...entry };
    this.recent.push(row);
    if (this.recent.length > KEEP) this.recent.splice(0, this.recent.length - KEEP);
    try {
      if (databaseEnabled()) {
        const at = new Date(row.at);
        await getPool().query(`SELECT mockora_ensure_audit_month($1)`, [at]);
        await getPool().query(
          `INSERT INTO mcp_audit (id, at, token_id, token_name, actor, tool, method, path, environment_id, status, result)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [row.id, at, row.tokenId, row.tokenName, row.actor, row.tool, row.method,
            row.path, row.environmentId, row.status, row.result]
        );
      } else if (this.file) {
        const file = this.file;
        // serialized so rotation never races an append
        const run = this.writing.then(async () => {
          await mkdir(path.dirname(file), { recursive: true });
          await this.rotateIfNeeded(file);
          await appendFile(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
        });
        this.writing = run.catch(() => undefined);
        await run;
      }
    } catch (err) {
      log.warn('audit.write_failed', { error: err instanceof Error ? err.message : String(err) });
    }
    return row;
  }

  /** Newest first. */
  async list(opts: { limit?: number; before?: string; environmentId?: string } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    if (databaseEnabled()) {
      const params: unknown[] = [];
      const where: string[] = [];
      if (opts.before) {
        params.push(new Date(opts.before));
        where.push(`at < $${params.length}`);
      }
      if (opts.environmentId) {
        params.push(opts.environmentId);
        where.push(`environment_id = $${params.length}`);
      }
      params.push(limit);
      const res = await getPool().query(
        `SELECT * FROM mcp_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY at DESC LIMIT $${params.length}`,
        params
      );
      return res.rows.map(
        (r): AuditEntry => ({
          id: r.id,
          at: new Date(r.at).toISOString(),
          tokenId: r.token_id,
          tokenName: r.token_name,
          actor: r.actor,
          tool: r.tool,
          method: r.method,
          path: r.path,
          environmentId: r.environment_id,
          status: r.status,
          result: r.result
        })
      );
    }
    return [...this.recent]
      .reverse()
      .filter((r) => !opts.before || r.at < opts.before)
      .filter((r) => !opts.environmentId || r.environmentId === opts.environmentId)
      .slice(0, limit);
  }
}
