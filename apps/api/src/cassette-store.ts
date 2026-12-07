import { copyFile, mkdir, open, readFile, rename, truncate, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  isSafeEnvironmentId,
  normalizeCassette,
  type CassetteDocument,
  type CassetteInteraction
} from '@mockora/shared';
import type { ControlPlaneRepository } from './db/repository.js';

/**
 * A1 cassette persistence. One durable entry per recorded interaction:
 * - Postgres: cassette_interactions rows (UNIQUE(environment_id, sequence)).
 * - File mode: append-only JSONL per environment, one write queue per
 *   environment, fsync on every append. Import replaces the file via a temp
 *   file + rename.
 */
export interface CassetteStore {
  load(environmentId: string): Promise<CassetteDocument>;
  /** `fence`: A2 fencing token of the writer (shared stores reject stale ones). */
  append(environmentId: string, interaction: CassetteInteraction, fence?: number): Promise<void>;
  replace(environmentId: string, doc: CassetteDocument): Promise<void>;
  clear(environmentId: string): Promise<void>;
  /** A2: record a new owner's token before it serves (shared stores only). */
  advanceFence?(environmentId: string, token: number, owner: string): Promise<number>;
}

export class CassetteFileCorruptError extends Error {
  readonly status = 500;
  constructor(file: string, line: number) {
    super(`Cassette file ${path.basename(file)} is corrupt at line ${line}; left untouched`);
    this.name = 'CassetteFileCorruptError';
  }
}

function assertSafeId(environmentId: string) {
  if (!isSafeEnvironmentId(environmentId)) {
    throw Object.assign(new Error('Invalid environment id'), { status: 400 });
  }
}

export class FileCassetteStore implements CassetteStore {
  private queues = new Map<string, Promise<unknown>>();

  constructor(private readonly dir: string) {}

  /** P-5: only validated ids become file names. */
  fileFor(environmentId: string) {
    assertSafeId(environmentId);
    return path.join(this.dir, `${environmentId}.jsonl`);
  }

  /** One write queue per environment: every op runs strictly in order. */
  private enqueue<T>(environmentId: string, op: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(environmentId) ?? Promise.resolve();
    const next = prev.then(op, op);
    const tail = next.catch(() => undefined);
    this.queues.set(environmentId, tail);
    void tail.then(() => {
      if (this.queues.get(environmentId) === tail) this.queues.delete(environmentId);
    });
    return next;
  }

  async load(environmentId: string): Promise<CassetteDocument> {
    const file = this.fileFor(environmentId);
    return this.enqueue(environmentId, async () => {
      let raw: string;
      try {
        raw = await readFile(file, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return normalizeCassette({ interactions: [] });
        }
        throw err;
      }
      const interactions: unknown[] = [];
      const lines = raw.split('\n');
      const endsClean = raw.endsWith('\n') || raw.length === 0;
      for (let n = 0; n < lines.length; n++) {
        const line = lines[n]!;
        if (!line.trim()) continue;
        try {
          interactions.push(JSON.parse(line));
        } catch {
          const isTornTail = n === lines.length - 1 && !endsClean;
          if (!isTornTail) throw new CassetteFileCorruptError(file, n + 1);
          // A crash mid-append left a partial last line: keep a copy, cut it off.
          await copyFile(file, `${file}.torn-${Date.now()}`);
          await truncate(file, Buffer.byteLength(raw, 'utf8') - Buffer.byteLength(line, 'utf8'));
        }
      }
      return normalizeCassette({ interactions });
    });
  }

  async append(environmentId: string, interaction: CassetteInteraction): Promise<void> {
    const file = this.fileFor(environmentId);
    await this.enqueue(environmentId, async () => {
      await mkdir(this.dir, { recursive: true });
      const fh = await open(file, 'a', 0o600);
      try {
        await fh.write(`${JSON.stringify(interaction)}\n`);
        await fh.sync();
      } finally {
        await fh.close();
      }
    });
  }

  async replace(environmentId: string, doc: CassetteDocument): Promise<void> {
    const file = this.fileFor(environmentId);
    await this.enqueue(environmentId, async () => {
      await mkdir(this.dir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      const fh = await open(tmp, 'w', 0o600);
      try {
        const body = doc.interactions.map((i) => JSON.stringify(i)).join('\n');
        await fh.write(body ? `${body}\n` : '');
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, file);
      try {
        const dirFh = await open(this.dir, 'r');
        await dirFh.sync().catch(() => undefined);
        await dirFh.close();
      } catch {
        /* directory fsync is best-effort (not supported everywhere) */
      }
    });
  }

  async clear(environmentId: string): Promise<void> {
    const file = this.fileFor(environmentId);
    await this.enqueue(environmentId, async () => {
      try {
        await unlink(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    });
  }
}

export class PgCassetteStore implements CassetteStore {
  constructor(private readonly repo: ControlPlaneRepository) {}
  load(environmentId: string) {
    return this.repo.getCassette(environmentId);
  }
  append(environmentId: string, interaction: CassetteInteraction, fence?: number) {
    return this.repo.appendCassetteInteraction(environmentId, interaction, fence);
  }
  advanceFence(environmentId: string, token: number, owner: string) {
    return this.repo.advanceFence(environmentId, token, owner);
  }
  async replace(environmentId: string, doc: CassetteDocument) {
    await this.repo.putCassette(environmentId, doc);
  }
  clear(environmentId: string) {
    return this.repo.clearCassette(environmentId);
  }
}
