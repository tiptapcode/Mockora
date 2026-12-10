import type { Request } from 'express';
import {
  SCENARIO_STARTED,
  type CassetteDocument,
  type CassetteInteraction,
  type CassetteMatchMode,
  type RouteDefinition,
  type RuntimeStateSnapshot
} from '@mockora/shared';
import {
  applyReplayMatch,
  CassetteSession,
  matchInteraction,
  type FailedCheck,
  type MatchResult,
  type ReplayRequest
} from './cassette.js';
import { RouteStateStore, type RoutePick } from './route-state.js';

/** Fail-closed when the shared authority cannot complete a stateful transition. */
export class AuthorityUnavailableError extends Error {
  readonly code = 'authority_unavailable';
  readonly retryAfterSec: number;

  constructor(message = 'Runtime state authority is unavailable', retryAfterSec = 2) {
    super(message);
    this.name = 'AuthorityUnavailableError';
    this.retryAfterSec = retryAfterSec;
  }
}

export class AuthorityEpochMismatchError extends Error {
  readonly code = 'epoch_mismatch';

  constructor(message = 'Cassette session epoch mismatch') {
    super(message);
    this.name = 'AuthorityEpochMismatchError';
  }
}

export type ScenarioView = {
  sessionEpoch: string;
  scenarios: Record<string, string>;
  routes: Array<{
    routeId: string;
    responseMode: string;
    position: number;
    scenarios: Array<{ name: string; state: string }>;
  }>;
};

export type ReplayConsumeInput = {
  doc: CassetteDocument;
  req: ReplayRequest;
  mode: CassetteMatchMode;
  idempotencyScope?: string | null;
  idempotencyBodyHash?: string;
};

export type ReplayConsumeResult =
  | { kind: 'hit'; interaction: CassetteInteraction; idempotent?: boolean }
  | { kind: 'miss'; failedChecks: FailedCheck[] }
  | {
      kind: 'idempotency_conflict';
      key: string;
    };

/**
 * Process-local or Redis-backed authority for sequence / scenario / cassette
 * transitions. Memory keeps desktop and single-pod behaviour; Redis makes the
 * same transitions globally correct across pods (fail-closed on outage).
 */
export interface RuntimeStateAuthority {
  readonly kind: 'memory' | 'redis';

  pick(req: Request, route: RouteDefinition): Promise<RoutePick>;
  resetRouteState(name?: string): Promise<void>;
  snapshot(): Promise<RuntimeStateSnapshot>;
  restore(snapshot: RuntimeStateSnapshot): Promise<void>;
  serialize(): Promise<string | null>;
  getVersion(): number;

  cassetteEpoch(): Promise<string>;
  /** Live session view for callers that still need the in-process shape. */
  cassetteSession(): CassetteSession;
  resetCassetteSession(): Promise<string>;
  /** SS-2: cassette + route state together. */
  resetSession(): Promise<string>;
  consumeReplay(input: ReplayConsumeInput): Promise<ReplayConsumeResult>;
  scenarioView(routes: RouteDefinition[]): Promise<Omit<ScenarioView, 'sessionEpoch'> & { sessionEpoch?: string }>;

  /** Optional readiness probe (Redis). Memory is always ready. */
  ready?(): Promise<boolean>;
  /** Metrics hook; Redis authority reports shed / RTT. */
  metrics?(): AuthorityMetrics;
}

export type AuthorityMetrics = {
  redisRttMs: number;
  shedCount: number;
  epochMismatchCount: number;
  errorCount: number;
};

/**
 * Today's process-local behaviour. Node still serialises one request at a
 * time per mock, so pick/consume stay race-free without locks.
 */
export class MemoryRuntimeStateAuthority implements RuntimeStateAuthority {
  readonly kind = 'memory' as const;
  private readonly routeState: RouteStateStore;
  private readonly session: CassetteSession;

  constructor(opts?: { routeState?: RouteStateStore; session?: CassetteSession }) {
    this.routeState = opts?.routeState ?? new RouteStateStore();
    this.session = opts?.session ?? new CassetteSession();
  }

  /** Exposed so RuntimeBackupFlusher can keep watching version. */
  getRouteStateStore() {
    return this.routeState;
  }

  cassetteSession() {
    return this.session;
  }

  getVersion() {
    return this.routeState.version;
  }

  async pick(req: Request, route: RouteDefinition): Promise<RoutePick> {
    return this.routeState.pick(req, route);
  }

  async resetRouteState(name?: string) {
    this.routeState.reset(name);
  }

  async snapshot() {
    return this.routeState.snapshot();
  }

  async restore(snapshot: RuntimeStateSnapshot) {
    this.routeState.restore(snapshot);
  }

  async serialize() {
    return this.routeState.serialize();
  }

  async cassetteEpoch() {
    return this.session.epoch;
  }

  async resetCassetteSession() {
    this.session.reset();
    return this.session.epoch;
  }

  async resetSession() {
    this.session.reset();
    this.routeState.reset();
    return this.session.epoch;
  }

  async consumeReplay(input: ReplayConsumeInput): Promise<ReplayConsumeResult> {
    const { doc, req, mode, idempotencyScope, idempotencyBodyHash } = input;
    if (idempotencyScope) {
      const cached = this.session.idempotency.get(idempotencyScope);
      if (cached) {
        if (idempotencyBodyHash !== undefined && cached.bodyHash !== idempotencyBodyHash) {
          return { kind: 'idempotency_conflict', key: idempotencyScope };
        }
        return { kind: 'hit', interaction: cached.interaction, idempotent: true };
      }
    }
    const matched = matchInteraction(doc, this.session, req, mode);
    if (!matched.ok) return { kind: 'miss', failedChecks: matched.failedChecks };
    applyReplayMatch(this.session, matched.interaction);
    if (idempotencyScope && idempotencyBodyHash !== undefined) {
      this.session.idempotency.set(idempotencyScope, {
        bodyHash: idempotencyBodyHash,
        interaction: matched.interaction
      });
    }
    return { kind: 'hit', interaction: matched.interaction };
  }

  async scenarioView(routes: RouteDefinition[]) {
    return {
      sessionEpoch: this.session.epoch,
      ...this.routeState.view(routes)
    };
  }

  async ready() {
    return true;
  }
}

/** Build a MatchResult-shaped miss for callers that still use FailedCheck[]. */
export function missOf(failedChecks: FailedCheck[]): MatchResult {
  return { ok: false, failedChecks };
}

export { SCENARIO_STARTED };
