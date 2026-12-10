import type {
  JournalEntry,
  JournalLimits,
  JournalMatchedBy,
  VerifyRequest,
  VerifyResult
} from '@mockora/shared';
import {
  RequestJournal,
  entryBytes,
  verifyJournal,
  type JournalCapture,
  type JournalRedaction
} from './journal.js';

export type JournalPageFilter = {
  unmatched?: boolean;
  matchedBy?: JournalMatchedBy;
  limit?: number;
  since?: number;
  beforeSeq?: number;
};

/**
 * Process-local or Redis-backed request journal. Memory keeps desktop /
 * single-pod behaviour; Redis makes append/page/verify globally correct.
 */
export interface SharedJournal {
  readonly kind: 'memory' | 'redis';
  readonly epoch: string;
  readonly epochStartedAt: number;
  readonly size: number;
  readonly byteSize: number;
  readonly limits: JournalLimits;

  append(capture: JournalCapture, now?: number): Promise<JournalEntry>;
  update(entry: JournalEntry, patch: Partial<Pick<JournalEntry, 'status' | 'stream'>>): Promise<void>;
  page(filter?: JournalPageFilter): Promise<{ entries: JournalEntry[]; more: boolean }>;
  verify(req: VerifyRequest, now?: number): Promise<VerifyResult>;
  reset(): Promise<{ epoch: string }>;
  markPriorEpoch(): void;
  /** Memory journal for RuntimeBackupFlusher; undefined for Redis (authority is the store). */
  asMemoryJournal?(): RequestJournal | undefined;
}

/** Today's in-memory journal, exposed through the async SharedJournal surface. */
export class MemorySharedJournal implements SharedJournal {
  readonly kind = 'memory' as const;
  private readonly journal: RequestJournal;

  constructor(opts?: {
    journal?: RequestJournal;
    limits?: Partial<JournalLimits>;
    redaction?: JournalRedaction;
    secretKey?: string;
    epoch?: string;
  }) {
    this.journal =
      opts?.journal ??
      new RequestJournal({
        limits: opts?.limits,
        redaction: opts?.redaction,
        secretKey: opts?.secretKey,
        epoch: opts?.epoch
      });
  }

  get epoch() {
    return this.journal.epoch;
  }
  get epochStartedAt() {
    return this.journal.epochStartedAt;
  }
  get size() {
    return this.journal.size;
  }
  get byteSize() {
    return this.journal.byteSize;
  }
  get limits() {
    return this.journal.limits;
  }

  asMemoryJournal() {
    return this.journal;
  }

  async append(capture: JournalCapture, now?: number) {
    return this.journal.append(capture, now);
  }

  async update(entry: JournalEntry, patch: Partial<Pick<JournalEntry, 'status' | 'stream'>>) {
    this.journal.update(entry, patch);
  }

  async page(filter: JournalPageFilter = {}) {
    return this.journal.page(filter);
  }

  async verify(req: VerifyRequest, now?: number) {
    return verifyJournal(this.journal, req, now);
  }

  async reset() {
    this.journal.reset();
    return { epoch: this.journal.epoch };
  }

  markPriorEpoch() {
    this.journal.markPriorEpoch();
  }
}

export { entryBytes };
