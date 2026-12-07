import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isSafeEnvironmentId,
  type JournalEntry,
  type RuntimeStateSnapshot
} from '@mockora/shared';
import { entryBytes, type RequestJournal } from './journal.js';
import type { RouteStateStore } from './route-state.js';

/** Written at every owner start so a later owner knows an epoch existed (RB-7). */
export type BackupMeta = { epoch: string; startedAt: number };

export type BackupSnapshot = {
  meta: BackupMeta | null;
  entries: JournalEntry[];
  state: RuntimeStateSnapshot | null;
  warnings: string[];
};

/**
 * §14.5: the asynchronous recovery copy of the journal and the scenario /
 * sequence state. Owner memory stays the source of truth; nothing here is on
 * the request path. Server mode: Redis (apps/api). Desktop: files.
 */
export interface RuntimeBackend {
  readonly kind: 'redis' | 'file';
  load(environmentId: string): Promise<BackupSnapshot>;
  writeMeta(environmentId: string, meta: BackupMeta): Promise<void>;
  /** Appends new or updated entries; `retained` is the live ring for compaction / trimming. */
  appendEntries(environmentId: string, entries: JournalEntry[], retained: JournalEntry[]): Promise<void>;
  writeState(environmentId: string, state: string): Promise<void>;
  clearJournal(environmentId: string): Promise<void>;
  clearState(environmentId: string): Promise<void>;
  /** RB-10: environment deleted. */
  remove(environmentId: string): Promise<void>;
}

/** Last write wins per entry id (a stream entry is written at open and close). */
export function dedupeEntries(entries: JournalEntry[]): JournalEntry[] {
  const byId = new Map<string, JournalEntry>();
  for (const e of entries) byId.set(e.id, e);
  return [...byId.values()];
}

function isEntry(v: unknown): v is JournalEntry {
  const e = v as JournalEntry;
  return (
    !!e &&
    typeof e === 'object' &&
    typeof e.id === 'string' &&
    typeof e.epoch === 'string' &&
    typeof e.ts === 'number' &&
    typeof e.method === 'string' &&
    typeof e.path === 'string' &&
    typeof e.body === 'string' &&
    typeof e.bodySha256 === 'string'
  );
}

export function isStateSnapshot(v: unknown): v is RuntimeStateSnapshot {
  const s = v as RuntimeStateSnapshot;
  return !!s && typeof s === 'object' && typeof s.scenarios === 'object' && typeof s.sequences === 'object';
}

/**
 * RB-2: desktop backup under MOCKORA_DATA_DIR/runtime/<envId>/:
 * `requests.jsonl` (appended) and `state.json` (temp file + rename), both
 * mode 0600. RB-3: the JSONL file is compacted to the live ring when it
 * passes 1.5x the cap. RB-5: a corrupt file is renamed to `.corrupt`.
 */
export class FileRuntimeBackend implements RuntimeBackend {
  readonly kind = 'file' as const;
  /** bytes / lines written per env since the last compaction */
  private written = new Map<string, { bytes: number; lines: number }>();

  constructor(
    private root: string,
    private caps: { maxEntries: number; maxBytes: number }
  ) {}

  private dir(environmentId: string) {
    if (!isSafeEnvironmentId(environmentId)) throw new Error('unsafe environment id');
    return path.join(this.root, 'runtime', environmentId);
  }

  private async ensureDir(environmentId: string) {
    const dir = this.dir(environmentId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private async quarantine(file: string, warnings: string[], why: string) {
    try {
      await rename(file, `${file}.corrupt`);
      warnings.push(`${path.basename(file)} ${why}; renamed to ${path.basename(file)}.corrupt`);
    } catch {
      /* already gone */
    }
  }

  async load(environmentId: string): Promise<BackupSnapshot> {
    const dir = this.dir(environmentId);
    const warnings: string[] = [];
    let meta: BackupMeta | null = null;
    let state: RuntimeStateSnapshot | null = null;
    const statePath = path.join(dir, 'state.json');
    try {
      const doc = JSON.parse(await readFile(statePath, 'utf8')) as { meta?: BackupMeta; state?: unknown };
      if (!doc || typeof doc !== 'object') throw new Error('not an object');
      if (doc.meta && typeof doc.meta.epoch === 'string') meta = doc.meta;
      if (doc.state !== undefined && doc.state !== null) {
        if (!isStateSnapshot(doc.state)) throw new Error('bad state');
        state = doc.state;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        await this.quarantine(statePath, warnings, 'is corrupt');
        // a prior epoch existed even if its file is unreadable
        meta = { epoch: 'unknown', startedAt: 0 };
      }
    }
    const journalPath = path.join(dir, 'requests.jsonl');
    let entries: JournalEntry[] = [];
    try {
      const text = await readFile(journalPath, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line) as unknown;
        if (!isEntry(parsed)) throw new Error('bad entry');
        entries.push(parsed);
      }
      entries = dedupeEntries(entries);
      this.written.set(environmentId, { bytes: Buffer.byteLength(text), lines: lines.length });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        await this.quarantine(journalPath, warnings, 'is corrupt');
        entries = [];
        meta = meta ?? { epoch: 'unknown', startedAt: 0 };
      }
    }
    return { meta, entries, state, warnings };
  }

  private async readStateDoc(environmentId: string): Promise<{ meta?: BackupMeta; state?: unknown }> {
    try {
      return JSON.parse(await readFile(path.join(this.dir(environmentId), 'state.json'), 'utf8'));
    } catch {
      return {};
    }
  }

  private async writeStateDoc(environmentId: string, doc: { meta?: BackupMeta; state?: unknown }) {
    const dir = await this.ensureDir(environmentId);
    const target = path.join(dir, 'state.json');
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(doc), { mode: 0o600 });
    await rename(tmp, target);
  }

  async writeMeta(environmentId: string, meta: BackupMeta) {
    const doc = await this.readStateDoc(environmentId);
    await this.writeStateDoc(environmentId, { ...doc, meta });
  }

  async writeState(environmentId: string, state: string) {
    const doc = await this.readStateDoc(environmentId);
    await this.writeStateDoc(environmentId, { ...doc, state: JSON.parse(state) });
  }

  async clearState(environmentId: string) {
    const doc = await this.readStateDoc(environmentId);
    await this.writeStateDoc(environmentId, { meta: doc.meta, state: null });
  }

  async appendEntries(environmentId: string, entries: JournalEntry[], retained: JournalEntry[]) {
    if (!entries.length) return;
    const dir = await this.ensureDir(environmentId);
    const file = path.join(dir, 'requests.jsonl');
    const w = this.written.get(environmentId) ?? { bytes: 0, lines: 0 };
    const chunk = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    const bytes = Buffer.byteLength(chunk);
    if (w.bytes + bytes > this.caps.maxBytes * 1.5 || w.lines + entries.length > this.caps.maxEntries * 1.5) {
      await this.compact(environmentId, retained);
      return;
    }
    const fh = await open(file, 'a', 0o600);
    try {
      await fh.appendFile(chunk);
    } finally {
      await fh.close();
    }
    await chmod(file, 0o600);
    this.written.set(environmentId, { bytes: w.bytes + bytes, lines: w.lines + entries.length });
  }

  /** RB-3: rewrite the file from the live ring (already within the caps). */
  async compact(environmentId: string, retained: JournalEntry[]) {
    const dir = await this.ensureDir(environmentId);
    const file = path.join(dir, 'requests.jsonl');
    const text = retained.length ? retained.map((e) => JSON.stringify(e)).join('\n') + '\n' : '';
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, file);
    this.written.set(environmentId, { bytes: Buffer.byteLength(text), lines: retained.length });
  }

  async clearJournal(environmentId: string) {
    const file = path.join(this.dir(environmentId), 'requests.jsonl');
    await rm(file, { force: true });
    this.written.delete(environmentId);
  }

  async remove(environmentId: string) {
    await rm(this.dir(environmentId), { recursive: true, force: true });
    this.written.delete(environmentId);
  }

  /** Test hook: current journal file size. */
  async journalFileBytes(environmentId: string) {
    try {
      return (await stat(path.join(this.dir(environmentId), 'requests.jsonl'))).size;
    } catch {
      return 0;
    }
  }
}

/**
 * RB-3: flush every 2 s when something changed, on a clean shutdown and
 * straight after a reset. RB-5: failures are logged and skipped; serving
 * never waits on the backup.
 */
export class RuntimeBackupFlusher {
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private stateVersionFlushed = -1;

  constructor(
    private backend: RuntimeBackend,
    private environmentId: string,
    private journal: RequestJournal,
    private state: RouteStateStore,
    private onError: (code: string, message: string) => void,
    private intervalMs = 2_000
  ) {}

  start() {
    if (this.timer) return;
    this.stateVersionFlushed = this.state.version;
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush() {
    if (this.journal.isDirty) {
      const { entries } = this.journal.takeDirty();
      try {
        await this.backend.appendEntries(this.environmentId, entries, this.journal.all());
      } catch (err) {
        this.onError('backup_flush_failed', `journal backup skipped: ${(err as Error).message}`);
      }
    }
    const version = this.state.version;
    if (version !== this.stateVersionFlushed) {
      const text = this.state.serialize();
      try {
        if (text === null) {
          this.onError('backup_state_too_large', 'scenario/sequence state is over 1 MB; not backed up');
        } else {
          await this.backend.writeState(this.environmentId, text);
        }
        this.stateVersionFlushed = version;
      } catch (err) {
        this.onError('backup_flush_failed', `state backup skipped: ${(err as Error).message}`);
      }
    }
  }

  /** RB-9: a reset clears the matching backup before the call returns. */
  async clearJournal() {
    await this.flushing?.catch(() => undefined);
    this.journal.takeDirty();
    await this.backend.clearJournal(this.environmentId);
  }

  async clearState() {
    await this.flushing?.catch(() => undefined);
    this.stateVersionFlushed = this.state.version;
    await this.backend.clearState(this.environmentId);
  }
}

export { entryBytes };
