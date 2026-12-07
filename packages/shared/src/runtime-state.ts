/**
 * §14 types: sequential responses and scenarios (SQ), SSE responses (SE),
 * the request journal and call verification (CV) and the runtime-state
 * backup (RB). Kept apart from index.ts so the cassette and route model
 * stay readable.
 */

/** SQ-1: how a route picks among its responses. `rules` is the default. */
export type RouteResponseMode = 'rules' | 'sequential' | 'random';

/** SQ-2: what a `sequential` route does after its last response. */
export type SequenceEnd = 'loop' | 'stick-on-last' | '404';

/** SQ-4: a response can require a scenario state and move it on. */
export interface ResponseScenario {
  name: string;
  /** Only eligible while the scenario is in this state (empty = any). */
  requiredState?: string;
  /** Returning this response moves the scenario to this state. */
  newState?: string;
}

/** WireMock's name for the state every scenario starts in. */
export const SCENARIO_STARTED = 'Started';

/** SE-2: one event of an `sse` response. */
export interface SseEventDefinition {
  event?: string;
  /** Templated like a static body. */
  data: string;
  /** Emitted verbatim when set; otherwise `<epoch>.<index>` (SE-5). */
  id?: string;
  retry?: number;
  /** Delay before the event is sent. */
  delayMs?: number;
}

export interface SseConfig {
  /** `events` (hand-built list) or `script` (handler gets send/end, SE-6). */
  source: 'events' | 'script';
  events: SseEventDefinition[];
  /** SE-3: close after the last event, or keep the stream open (heartbeats). */
  afterLast: 'close' | 'keep-open';
  /** SE-4: drop the connection after this many events of the list (no final event). */
  dropAfter?: number | null;
  /** SE-4: random extra delay in [0, jitterMs] before each event. */
  jitterMs?: number;
}

export const SSE_LIMITS = {
  maxEventsPerStream: 1_000,
  maxStreamMs: 10 * 60_000,
  maxConcurrentStreams: 100,
  keepAliveMs: 15_000,
  /** SE-6: a stream whose unsent buffer passes this is dropped. */
  maxBufferedBytes: 1024 * 1024
} as const;

export function createDefaultSseConfig(partial?: Partial<SseConfig>): SseConfig {
  return {
    source: partial?.source === 'script' ? 'script' : 'events',
    events: Array.isArray(partial?.events)
      ? partial!.events
          .filter((e) => e && typeof e === 'object')
          .map((e) => ({
            ...(typeof e.event === 'string' && e.event ? { event: e.event } : {}),
            data: typeof e.data === 'string' ? e.data : JSON.stringify(e.data ?? ''),
            ...(typeof e.id === 'string' && e.id ? { id: e.id } : {}),
            ...(Number.isFinite(e.retry) ? { retry: Number(e.retry) } : {}),
            delayMs: Math.max(0, Number(e.delayMs) || 0)
          }))
      : [],
    afterLast: partial?.afterLast === 'keep-open' ? 'keep-open' : 'close',
    dropAfter:
      typeof partial?.dropAfter === 'number' && partial.dropAfter > 0
        ? Math.floor(partial.dropAfter)
        : null,
    jitterMs: Math.max(0, Number(partial?.jitterMs) || 0)
  };
}

/** CV-9: what handled an inbound /m request (CRUD, GraphQL and SOAP routes are `route`). */
export const JOURNAL_MATCHED_BY = ['route', 'cassette', 'miss', 'proxy'] as const;
export type JournalMatchedBy = (typeof JOURNAL_MATCHED_BY)[number];

/** CV-1: one journaled inbound request (redacted before storage). */
export interface JournalEntry {
  id: string;
  /** Monotonic per environment (order of arrival). */
  seq: number;
  /** Owner epoch the request was served under (CV-8). */
  epoch: string;
  timestamp: string;
  /** Epoch ms of `timestamp`. */
  ts: number;
  method: string;
  /** Path without the query string. */
  path: string;
  /** Normalized path + query (SEC-3 redaction applied). */
  url: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string>;
  /**
   * Q7: HMAC-SHA256 (per-org H-7 key) of each redacted header's real value,
   * so verify can match a secret header by equality without storing it.
   * Internal: never returned by the API.
   */
  secretHeaderHmacs?: Record<string, string>;
  /** Stored body (utf8 or base64), truncated at the body cap. */
  body: string;
  bodyEncoding: 'utf8' | 'base64';
  bodyBytes: number;
  /** CV-7: SHA-256 (hex) of the full body, always stored. */
  bodySha256: string;
  bodyTruncated: boolean;
  matchedBy: JournalMatchedBy;
  matchedRouteId?: string;
  idempotentReplay: boolean;
  status: number;
  /** SE-10: set for SSE streams. */
  stream?: { open: boolean; events: number; endReason?: string };
  /** RB-8: loaded from the backup after a restart. */
  restored?: boolean;
}

export const JOURNAL_LIMITS = {
  maxEntries: 10_000,
  maxAgeMs: 24 * 60 * 60_000,
  maxBytes: 64 * 1024 * 1024,
  maxBodyBytes: 64 * 1024
} as const;

export type JournalLimits = {
  maxEntries: number;
  maxAgeMs: number;
  maxBytes: number;
  maxBodyBytes: number;
};

/** CV-2: body matcher. Exactly one of equals / contains / jsonPath. */
export interface VerifyBodyMatcher {
  equals?: unknown;
  contains?: string;
  /** `$.amount` (exists) or `$.amount == 50000`; filters/scripts never run. */
  jsonPath?: string;
  /** With `jsonPath`: a selected value must deep-equal this. */
  jsonPathEquals?: unknown;
}

export interface VerifyCount {
  exactly?: number;
  atLeast?: number;
  atMost?: number;
}

export interface VerifyRequest {
  method?: string;
  /** Exact path (no query). */
  path?: string;
  /** RE2 pattern over the path (CV-10). */
  pathRegex?: string;
  query?: Record<string, string>;
  /**
   * Header name → expected value, or `true` / `false` for "was / was not
   * sent". A secret header's value is compared by keyed hash (Q7) and needs
   * the write scope or the editor role (R3-2); `[REDACTED]` is rejected.
   */
  headers?: Record<string, string | boolean>;
  body?: VerifyBodyMatcher;
  /** ISO time or epoch ms. */
  since?: string | number;
  until?: string | number;
  matchedBy?: JournalMatchedBy;
  idempotentReplay?: boolean;
  count?: VerifyCount | number;
  /** Owner epoch the test started under (CV-8). */
  epoch?: string;
  /** RB-7: only with `atLeast`. */
  allowRestored?: boolean;
  limit?: number;
}

export interface VerifyNearMiss {
  entry: JournalEntry;
  matchedFields: number;
  failedFields: string[];
}

export interface VerifyResult {
  ok: boolean;
  actualCount: number;
  /** Entries whose truncated body could not be checked (CV-7). */
  indeterminateCount: number;
  matches: JournalEntry[];
  nearMisses: VerifyNearMiss[];
  epoch: string;
  source: 'live' | 'restored';
  expected: VerifyCount;
}

/** RB: serialized scenario + sequence state (capped at 1 MB). */
export interface RuntimeStateSnapshot {
  scenarios: Record<string, string>;
  sequences: Record<string, number>;
  rng: Record<string, number>;
}

export const RUNTIME_STATE_MAX_BYTES = 1024 * 1024;
