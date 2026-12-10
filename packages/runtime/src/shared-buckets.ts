import { applyCrud, type BucketStore, type CrudRequest, type CrudResult } from './crud.js';

/**
 * Process-local or Redis-backed CRUD bucket store. Memory keeps desktop /
 * single-pod behaviour; Redis makes mutations globally visible across pods.
 */
export interface SharedBucketStore {
  readonly kind: 'memory' | 'redis';
  /**
   * Replace bucket contents from the environment definition.
   * `force: true` always replaces (definition data changed). Without force,
   * Redis keeps existing shared state so a second pod start does not wipe
   * live mutations.
   */
  seed(fromDefinition: Record<string, unknown>, opts?: { force?: boolean }): Promise<void>;
  ensureBucket(bucketId: string): Promise<void>;
  handle(bucketId: string, req: CrudRequest): Promise<CrudResult>;
  snapshot(): Promise<Record<string, unknown>>;
  ready?(): Promise<boolean>;
  close?(): Promise<void>;
}

/** In-memory buckets — today's Map, behind the async SharedBucketStore surface. */
export class MemorySharedBucketStore implements SharedBucketStore {
  readonly kind = 'memory' as const;
  private readonly store: BucketStore;

  constructor(store?: BucketStore) {
    this.store = store ?? new Map();
  }

  async seed(fromDefinition: Record<string, unknown>, _opts?: { force?: boolean }) {
    this.store.clear();
    for (const [id, value] of Object.entries(fromDefinition)) {
      this.store.set(id, value);
    }
  }

  async ensureBucket(bucketId: string) {
    if (!this.store.has(bucketId)) this.store.set(bucketId, []);
  }

  async handle(bucketId: string, req: CrudRequest) {
    await this.ensureBucket(bucketId);
    return applyCrud(this.store, bucketId, req);
  }

  async snapshot() {
    const out: Record<string, unknown> = {};
    for (const [k, v] of this.store) out[k] = v;
    return out;
  }
}

/**
 * Cluster-wide SSE concurrent-stream admission. Memory mirrors today's
 * per-process Set; Redis counts open streams across pods.
 */
export interface SharedSseGate {
  readonly kind: 'memory' | 'redis';
  tryAcquire(limit: number): Promise<'ok' | 'limit'>;
  release(): Promise<void>;
  ready?(): Promise<boolean>;
  close?(): Promise<void>;
}

/** Process-local stream counter (same semantics as checking `streams.size`). */
export class MemorySharedSseGate implements SharedSseGate {
  readonly kind = 'memory' as const;
  private open = 0;

  async tryAcquire(limit: number) {
    if (this.open >= limit) return 'limit' as const;
    this.open += 1;
    return 'ok' as const;
  }

  async release() {
    if (this.open > 0) this.open -= 1;
  }
}
