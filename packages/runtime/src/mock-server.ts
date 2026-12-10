import cors from 'cors';
import express, {
  type Router,
  type Express,
  type NextFunction,
  type Request,
  type Response as ExpressResponse
} from 'express';
import { readFile, realpath } from 'node:fs/promises';
import nodePath from 'node:path';
import {
  createServer as createHttpServer,
  type Server as HttpServer
} from 'node:http';
import {
  createServer as createHttpsServer,
  type Server as HttpsServer
} from 'node:https';
import { WebSocketServer } from 'ws';
import type {
  CallbackDefinition,
  CassetteDocument,
  EnvironmentDefinition,
  JournalEntry,
  JournalLimits,
  JournalMatchedBy,
  VerifyRequest,
  VerifyResult,
  RequestLogEntry,
  RouteDefinition,
  RouteResponse,
  SkippedRoute
} from '@mockora/shared';
import {
  escapeRouterText,
  toRouterPath,
  CASSETTE_LIMITS,
  createDefaultProtocols,
  createEmptyCassette,
  DEFAULT_REDACTED_QUERY_PARAMS,
  headersToMulti,
  headersToRecord,
  normalizeBasePath,
  interactionBytes,
  normalizeCassette,
  normalizeRequestPath,
  redactCapturedHeaders,
  redactQueryParamsIn,
  rechainStates,
  type BodyFormat,
  type CassetteInteraction,
  type CassetteLimits
} from '@mockora/shared';

/** L16: the Content-Type a body format implies when no header row sets one. */
const IMPLIED_CONTENT_TYPE: Partial<Record<BodyFormat, string>> = {
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'application/yaml',
  javascript: 'text/javascript'
};
import {
  captureRequestHeaders,
  CassetteSession,
  decodeBody,
  encodeBody,
  getIdempotencyKey,
  hashBody,
  redactResponseHeaders,
  type RedactionConfig
} from './cassette.js';
import {
  AuthorityEpochMismatchError,
  AuthorityUnavailableError,
  MemoryRuntimeStateAuthority,
  type RuntimeStateAuthority
} from './state-authority.js';
import { MemorySharedJournal, type SharedJournal } from './shared-journal.js';
import {
  MemorySharedBucketStore,
  MemorySharedSseGate,
  type SharedBucketStore,
  type SharedSseGate
} from './shared-buckets.js';
import { parseBucket } from './crud.js';
import {
  EgressDeniedError,
  OPEN_EGRESS,
  type EgressPolicy,
  type LookupFn
} from './egress.js';
import {
  decodeContentEncoding,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  firstHeader,
  forwardRequest,
  UpstreamBodyTooLargeError,
  DEFAULT_UPSTREAM_MAX_BYTES,
  UpstreamTimeoutError,
  type MultiHeaders
} from './forward.js';
import {
  executeGraphQLRequest,
  parseGraphQLGetQuery
} from './graphql.js';
import { startGrpcServer, type GrpcServerHandle } from './grpc-server.js';
import { selectResponse } from './rules.js';
import {
  RequestJournal,
  type JournalCapture
} from './journal.js';
import { RouteStateStore } from './route-state.js';
import {
  RuntimeBackupFlusher,
  type RuntimeBackend
} from './runtime-backup.js';
import {
  DEFAULT_SSE_LIMITS,
  delayFor,
  resolveSseStart,
  sseEventId,
  SseStream,
  type SseLimits
} from './sse.js';
import {
  executeHandler,
  executeStreamingHandler,
  ScriptTimeoutError,
  type HandlerEvent,
  type UpstreamResponse
} from './script-executor.js';
import { handleSoapRequest } from './soap.js';
import { renderTemplate } from './template.js';

export type LogListener = (entry: RequestLogEntry) => void;
/**
 * A1 persistence seam: one durable append per recorded entry. The server
 * awaits the append before answering, so an acknowledged RECORD response is
 * never lost (X18). Implementations serialise per environment.
 */
export type CassetteSink = {
  append: (interaction: CassetteInteraction) => Promise<void>;
};

export type CassetteWarning = {
  environmentId: string;
  code: 'cap_entries' | 'cap_bytes' | 'cap_body' | 'sse_not_recorded' | 'append_failed';
  message: string;
};

export type MockServerOptions = {
  cassette?: CassetteDocument;
  /** Durable append for RECORD (A1). Without it entries live in memory only. */
  cassetteSink?: CassetteSink;
  /** SEC-4 caps (tests may lower them). */
  cassetteLimits?: CassetteLimits;
  /** SEC-3 configurable redaction lists. */
  redaction?: RedactionConfig;
  /** H-7: body hashes are HMAC-SHA256 with this (per-org) key when set. */
  hashKey?: string;
  /**
   * A2 / E4: checked before every request. Returning false answers 503 with
   * Retry-After: 2 (self-fencing after a lost or unrenewed lease).
   */
  admit?: () => boolean;
  onCassetteWarning?: (warning: CassetteWarning) => void;
  /**
   * Server (multi-tenant) mode: RECORD/REPLAY need the environment token and
   * egress is deny-by-default (A4). Desktop/local mode leaves both off.
   */
  serverMode?: boolean;
  /** Current egress policy (read per request so allow-list edits apply live). */
  egressPolicy?: () => EgressPolicy;
  /** Verify a presented environment access token (hash compare). */
  verifyEnvToken?: (token: string) => boolean | Promise<boolean>;
  /** RF-7 upstream timeout. Default 30s. */
  upstreamTimeoutMs?: number;
  /** D-11: cap on an upstream body read by proxy / forward-mutate. Default 5 MB. */
  upstreamMaxBytes?: number;
  /** Server mode: file responses must resolve inside this directory. */
  fileRoot?: string | null;
  /** DNS lookup override (tests). */
  lookup?: LookupFn;
  /**
   * D-2 / A4 (X40): desktop/local mode. Mock listeners bind loopback only,
   * whatever the environment's hostname says, unless `allowLanBind` is set.
   */
  loopbackOnly?: boolean;
  /** Explicit opt-in (MOCKORA_DESKTOP_ALLOW_LAN=1) to honour a non-loopback hostname. */
  allowLanBind?: boolean;
  /** Non-fatal runtime notices (e.g. a bind host that was overridden). */
  onWarning?: (code: string, message: string) => void;
  /** CV-7 journal caps (tests lower them; MOCKORA_JOURNAL_MAX_BYTES in the API). */
  journalLimits?: Partial<JournalLimits>;
  /** SE-7 / SE-1 stream caps and keep-alive (tests lower them). */
  sseLimits?: Partial<SseLimits>;
  /** §14.5 recovery copy of the journal and scenario/sequence state. */
  runtimeBackend?: RuntimeBackend;
  /** RB-3 flush interval (default 2 s). */
  backupIntervalMs?: number;
  /**
   * Shared sequence / scenario / cassette authority. Defaults to in-memory
   * (desktop / single-pod). Server multi-pod passes a Redis-backed authority.
   */
  stateAuthority?: RuntimeStateAuthority;
  /**
   * Shared request journal for multipod verify/list. Defaults to in-memory.
   * When Redis-backed, append awaits Redis before the response end flushes.
   */
  sharedJournal?: SharedJournal;
  /**
   * Shared CRUD buckets for multipod. Defaults to in-memory.
   * When Redis-backed, mutations are visible on every pod.
   */
  sharedBucketStore?: SharedBucketStore;
  /**
   * Shared SSE concurrent-stream gate. Defaults to in-memory.
   * When Redis-backed, the env-wide stream cap is cluster-global.
   */
  sharedSseGate?: SharedSseGate;
};

/** CV-9: per-request journal context, filled in by whoever answers. */
type JournalCtx = {
  matchedBy: JournalMatchedBy;
  matchedRouteId?: string;
  idempotentReplay: boolean;
  /** SE-10: set when an SSE stream owns the entry. */
  entry?: JournalEntry;
  done: boolean;
};

function journalCtx(res: ExpressResponse): JournalCtx | undefined {
  return (res.locals as { mockoraJournal?: JournalCtx }).mockoraJournal;
}

function markJournal(res: ExpressResponse, patch: Partial<JournalCtx>) {
  const ctx = journalCtx(res);
  if (ctx) Object.assign(ctx, patch);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * A2 / N-5: answer 503 + Retry-After: 2 (not_owner). With `detach`, the
 * request's own handler is still running: its later writes are swallowed so
 * it cannot throw "headers already sent" or reach the client.
 */
function answerNotOwner(res: ExpressResponse, detach = false) {
  res.setHeader('Retry-After', '2');
  if (detach) res.setHeader('Connection', 'close');
  res.status(503).json({
    error: 'Environment ownership is moving to another instance; retry shortly',
    reason: 'not_owner'
  });
  if (!detach) return;
  const swallow = function (this: unknown) {
    return res;
  };
  const r = res as unknown as Record<string, unknown>;
  for (const m of ['writeHead', 'setHeader', 'removeHeader', 'write', 'end', 'send', 'json', 'status', 'set', 'header', 'type', 'sendStatus', 'sendFile', 'redirect', 'append', 'cookie']) {
    r[m] = swallow;
  }
}

/**
 * D-2: the address a mock listener binds. Server mode keeps the configured
 * hostname (default all interfaces, so other pods can reach it). Desktop/local
 * mode binds 127.0.0.1 unless the hostname is already loopback or the user
 * explicitly opted in to LAN exposure.
 */
export function resolveBindHost(
  hostname: string | undefined,
  opts: { loopbackOnly?: boolean; allowLanBind?: boolean } = {}
): { host: string; overridden: boolean } {
  const configured = (hostname ?? '').trim() || '0.0.0.0';
  if (!opts.loopbackOnly || opts.allowLanBind) return { host: configured, overridden: false };
  if (LOOPBACK_HOSTS.has(configured.toLowerCase())) return { host: configured, overridden: false };
  if (/^127\.\d+\.\d+\.\d+$/.test(configured)) return { host: configured, overridden: false };
  return { host: '127.0.0.1', overridden: true };
}

export const ENV_TOKEN_HEADER = 'x-mockora-env-token';
const BODY_LIMIT_BYTES = 5 * 1024 * 1024;

type RawRequest = Request & { rawBody?: Buffer };

function rawBodyOf(req: Request): Buffer | undefined {
  return (req as RawRequest).rawBody;
}

/** Flatten multi-value headers for script contexts (Set-Cookie joined). */
function flattenHeaders(headers: MultiHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k] = v.join(', ');
  return out;
}

/** Studio log preview: JSON/text decoded, binary summarised. */
function logBody(headers: MultiHeaders, body: Buffer): unknown {
  const ct = (headers['content-type']?.[0] ?? '').toLowerCase();
  if (!body.length) return undefined;
  if (ct.includes('json')) {
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      /* fall through */
    }
  }
  if (!ct || ct.startsWith('text/') || ct.includes('json') || ct.includes('xml')) {
    return body.length > 64 * 1024 ? `${body.subarray(0, 64 * 1024).toString('utf8')}…` : body.toString('utf8');
  }
  return `<${body.length} bytes ${ct}>`;
}

/**
 * Read the request body once as raw bytes (RF-5), then parse it the way the
 * old express.json / express.text / express.raw stack did, so route
 * handlers and scripts see the same `req.body` as before.
 */
function rawBodyMiddleware() {
  const raw = express.raw({ type: () => true, limit: BODY_LIMIT_BYTES });
  return (req: Request, res: ExpressResponse, next: NextFunction) => {
    raw(req, res, (err?: unknown) => {
      if (err) {
        const status = (err as { status?: number }).status ?? 400;
        res.status(status).json({
          error: status === 413 ? 'Request body too large' : 'Invalid request body'
        });
        return;
      }
      const buf = Buffer.isBuffer(req.body) ? (req.body as Buffer) : undefined;
      (req as RawRequest).rawBody = buf;
      if (!buf) {
        req.body = undefined;
        return next();
      }
      if (req.is('application/json')) {
        if (!buf.length) {
          req.body = {};
          return next();
        }
        try {
          req.body = JSON.parse(buf.toString('utf8'));
        } catch {
          res.status(400).json({ error: 'Invalid JSON body' });
          return;
        }
        return next();
      }
      if (req.is(['text/*', 'application/xml', 'text/xml', 'application/soap+xml'])) {
        req.body = buf.toString('utf8');
        return next();
      }
      if (req.is('application/octet-stream')) {
        req.body = buf;
        return next();
      }
      // Form, multipart and other types were never parsed before: keep raw only.
      req.body = undefined;
      next();
    });
  };
}

function extractEnvToken(req: Request): { token: string; via: 'header' | 'bearer' } | null {
  const header = req.headers[ENV_TOKEN_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (fromHeader?.trim()) return { token: fromHeader.trim(), via: 'header' };
  const auth = req.headers.authorization;
  const m = typeof auth === 'string' ? /^Bearer\s+(.+)$/i.exec(auth.trim()) : null;
  if (m?.[1]) return { token: m[1].trim(), via: 'bearer' };
  return null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function headersFromReq(
  headers: Request['headers']
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) out[key] = value;
  return out;
}

type UpstreamCtx = {
  policy: EgressPolicy;
  timeoutMs: number;
  lookup?: LookupFn;
  maxBodyBytes: number;
};

/** Forward-mutate / proxy upstream call through the egress policy (A4). */
async function fetchUpstream(
  originBaseUrl: string,
  req: Request,
  forwardHeaders: boolean,
  originPath: string | undefined,
  ctx: UpstreamCtx
): Promise<UpstreamResponse & { raw: { headers: MultiHeaders; body: Buffer } }> {
  const path = originPath ?? req.originalUrl;
  const result = await forwardRequest({
    targetBaseUrl: originBaseUrl,
    path,
    method: req.method,
    headers: forwardHeaders ? headersFromReq(req.headers) : {},
    body: rawBodyOf(req),
    policy: ctx.policy,
    timeoutMs: ctx.timeoutMs,
    lookup: ctx.lookup,
    dropRequestHeaders: [ENV_TOKEN_HEADER],
    maxBodyBytes: ctx.maxBodyBytes
  });
  const decoded = decodeContentEncoding(
    result.body,
    firstHeader(result.headers, 'content-encoding'),
    ctx.maxBodyBytes
  );
  const headers: MultiHeaders = { ...result.headers };
  if (decoded.decoded) delete headers['content-encoding'];
  const contentType = firstHeader(headers, 'content-type') ?? '';
  let body: unknown = decoded.body.toString('utf8');
  if (contentType.includes('application/json')) {
    try {
      body = JSON.parse(body as string);
    } catch {
      /* keep text */
    }
  }
  return {
    statusCode: result.status,
    headers: flattenHeaders(headers),
    body,
    raw: { headers, body: decoded.body }
  };
}

/** JSON body for an upstream failure; carries `reason` for policy/cap refusals. */
function upstreamErrorBody(error: unknown, message: string): Record<string, unknown> {
  if (error instanceof EgressDeniedError) return { error: message, reason: 'egress_denied', detail: error.reason };
  if (error instanceof UpstreamBodyTooLargeError) {
    return { error: message, reason: error.reason, limit: error.limit };
  }
  return { error: message };
}

function upstreamErrorStatus(error: unknown) {
  if (error instanceof EgressDeniedError) return 403;
  if (error instanceof UpstreamTimeoutError) return 504;
  return 502;
}

/** A5: fields whose change needs a new listener (restart), everything else hot-swaps. */
export function listenConfigKey(env: EnvironmentDefinition) {
  return JSON.stringify({
    port: env.port,
    hostname: env.hostname,
    tls: env.tls ?? null,
    grpc: env.protocols?.grpc ?? null
  });
}

/** A7: content-type taken from the body when the handler sets none. */
export function deriveContentType(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return 'application/octet-stream';
  if (typeof body === 'string') {
    const t = body.trim();
    if ((t.startsWith('{') || t.startsWith('[')) && t.length > 1) {
      try {
        JSON.parse(t);
        return 'application/json; charset=utf-8';
      } catch {
        /* not JSON */
      }
    }
    return 'text/plain; charset=utf-8';
  }
  return 'application/json; charset=utf-8';
}

function withDerivedContentType(headers: Record<string, string>, body: unknown) {
  if (Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) return headers;
  const ct = deriveContentType(body);
  return ct ? { ...headers, 'content-type': ct } : headers;
}

/** Q7: the secret-header HMACs stay inside the runtime (and its backup). */
function publicEntry(e: JournalEntry): JournalEntry {
  if (!e.secretHeaderHmacs) return e;
  const rest = { ...e };
  delete rest.secretHeaderHmacs;
  return rest;
}

export class MockServer {
  private app: Express;
  /** A5: the route table; swapped atomically by apply(). */
  private router: Router = express.Router();
  /** Router being built by the mount* helpers. */
  private building: Router = this.router;
  private server: (HttpServer | HttpsServer) & { kill?: (cb?: () => void) => void } | null =
    null;
  private wss: WebSocketServer | null = null;
  private environment: EnvironmentDefinition;
  private logs: RequestLogEntry[] = [];
  /** N-5: responses in flight (answered 503 on a fenced stop). */
  private inflight = new Set<ExpressResponse>();
  private fencing = false;
  private listeners = new Set<LogListener>();
  private sharedBuckets: SharedBucketStore;
  private bucketMirror: Record<string, unknown> = {};
  private sharedSseGate: SharedSseGate;
  private grpc: GrpcServerHandle | null = null;
  private cassette: CassetteDocument;
  private cassetteSession = new CassetteSession();
  /** A1: next sequence, assigned on arrival. */
  private nextSequence = 1;
  private cassetteBytes = 0;
  /** Bumped on upload/clear so in-flight records of the old cassette are dropped. */
  private cassetteGeneration = 0;
  private pendingAppends = new Set<Promise<void>>();
  private options: MockServerOptions;
  private boundHost: string | null = null;
  /** D-8: set while replaceCassette() swaps the durable cassette. */
  private cassetteGate: Promise<void> | null = null;
  /** CV-1 / CV-8: request journal for this owner epoch. */
  private journal: RequestJournal;
  /** Process-local or Redis-backed journal (verify/list/append). */
  private sharedJournal: SharedJournal;
  /** SQ-4..SQ-7: scenario and sequence state for this owner epoch. */
  private routeState = new RouteStateStore();
  /** Process-local or Redis-backed authority for stateful transitions. */
  private stateAuthority: RuntimeStateAuthority;
  private backup: RuntimeBackupFlusher | null = null;
  /** SE-7: open SSE streams. */
  private streams = new Set<SseStream>();
  private sseLimits: SseLimits;
  /** RP-1: routes left out of the current route table. */
  private skipped: SkippedRoute[] = [];

  constructor(environment: EnvironmentDefinition, options: MockServerOptions = {}) {
    this.environment = {
      ...environment,
      protocols: environment.protocols ?? createDefaultProtocols(),
      trafficMode: environment.trafficMode ?? 'mock',
      cassetteTargetBaseUrl: environment.cassetteTargetBaseUrl ?? ''
    };
    this.options = options;
    this.stateAuthority =
      options.stateAuthority ??
      new MemoryRuntimeStateAuthority({
        routeState: this.routeState,
        session: this.cassetteSession
      });
    this.journal = new RequestJournal({
      limits: options.journalLimits,
      // Q7: redacted header values keep an HMAC under the per-org H-7 key
      secretKey: options.hashKey,
      redaction: {
        headers: options.redaction?.requestHeaders,
        queryParams: options.redaction?.queryParams
      }
    });
    this.sharedJournal =
      options.sharedJournal ??
      new MemorySharedJournal({
        journal: this.journal
      });
    this.sharedBuckets = options.sharedBucketStore ?? new MemorySharedBucketStore();
    this.sharedSseGate = options.sharedSseGate ?? new MemorySharedSseGate();
    this.sseLimits = { ...DEFAULT_SSE_LIMITS, ...(options.sseLimits ?? {}) };
    this.cassette = createEmptyCassette();
    this.loadCassette(options.cassette ?? createEmptyCassette());
    this.app = express();
    this.app.use((req, res, next) => {
      // N-5: track in-flight responses so a fenced stop can answer them
      this.inflight.add(res);
      const done = () => this.inflight.delete(res);
      res.once('finish', done);
      res.once('close', done);
      // A2 / E4: an owner that lost (or can no longer prove) its lease stops
      // serving at once; clients retry and land on the new owner.
      if (this.fencing || (this.options.admit && !this.options.admit())) {
        answerNotOwner(res);
        return;
      }
      this.attachJournal(req, res);
      next();
    });
    this.app.use((req, res, next) => {
      this.envTokenGuard(req, res, next).catch(next);
    });
    this.app.use(rawBodyMiddleware());
    this.app.use((_req, res, next) => {
      // A2 / SQ-7: the session epoch (replay state, scenarios, sequences and
      // SSE resume ids all reset when it changes). Refresh from Redis when
      // available so peer-pod resets show up; fall back to the mirror on error.
      void this.stateAuthority
        .cassetteEpoch()
        .then((epoch) => {
          res.setHeader('X-Mockora-Session', epoch);
          next();
        })
        .catch(() => {
          res.setHeader('X-Mockora-Session', this.stateAuthority.cassetteSession().epoch);
          next();
        });
    });
    const corsMiddleware = cors({
      exposedHeaders: ['X-Mockora-Session', 'X-Mockora-Cassette', 'X-Idempotent-Replay', 'X-Mockora-Sequence']
    });
    // CORS follows the live definition so a settings save needs no restart (A5)
    this.app.use((req, res, next) => {
      if (this.environment.cors) corsMiddleware(req, res, next);
      else next();
    });
    void this.seedBuckets(false);
    this.router = this.buildRouter();
    // Each request runs on the table that was current when it arrived
    this.app.use((req, res, next) => this.router(req, res, next));
  }

  /** RP-1: enabled routes the router could not take (invalid paths). */
  get skippedRoutes(): SkippedRoute[] {
    return [...this.skipped];
  }

  private buildRouter() {
    const router = express.Router();
    this.building = router;
    this.skipped = [];
    this.mountRoutes();
    this.mountProtocolRoutes();
    this.mountProxyFallback();
    return router;
  }

  /**
   * A5 hot-reload. Swaps the route table atomically and keeps the replay
   * session, the idempotency cache and pending appends. Returns
   * `{ restartRequired: true }` (and changes nothing) when the listen config
   * changed; the caller must then restart. A traffic-mode change is an SS-2
   * event; leaving RECORD flushes pending appends first.
   */
  async apply(environment: EnvironmentDefinition): Promise<{ restartRequired: boolean; sessionReset: boolean }> {
    const prev = this.environment;
    if (listenConfigKey(prev) !== listenConfigKey(environment)) {
      return { restartRequired: true, sessionReset: false };
    }
    const next: EnvironmentDefinition = {
      ...environment,
      protocols: environment.protocols ?? createDefaultProtocols(),
      trafficMode: environment.trafficMode ?? 'mock',
      cassetteTargetBaseUrl: environment.cassetteTargetBaseUrl ?? ''
    };
    const prevMode = prev.trafficMode ?? 'mock';
    const nextMode = next.trafficMode ?? 'mock';
    const dataChanged = JSON.stringify(prev.data) !== JSON.stringify(next.data);
    this.environment = next;
    if (dataChanged) await this.seedBuckets(true);
    this.router = this.buildRouter();
    let sessionReset = false;
    if (prevMode !== nextMode) {
      // A5: nothing recorded may be lost when switching away from RECORD
      if (prevMode === 'record') await this.flushCassette();
      await this.resetSession();
      sessionReset = true;
    }
    return { restartRequired: false, sessionReset };
  }

  /** Current cassette (strict chain re-derived from sequence order). */
  getCassette(): CassetteDocument {
    return { version: 1, interactions: rechainStates(this.cassette.interactions) };
  }

  getCassetteStats() {
    return {
      entries: this.cassette.interactions.length,
      bytes: this.cassetteBytes,
      nextSequence: this.nextSequence,
      pendingAppends: this.pendingAppends.size
    };
  }

  get sessionEpoch() {
    return this.stateAuthority.cassetteSession().epoch;
  }

  /** MCP get_cassette_summary: replay session state and used occurrences (no bodies). */
  cassetteSessionView() {
    const s = this.stateAuthority.cassetteSession();
    return {
      epoch: s.epoch,
      state: s.currentState,
      usedOccurrences: s.used.size,
      usedSequences: [...s.used].sort((a, b) => a - b).slice(0, 1000)
    };
  }

  private loadCassette(doc: CassetteDocument) {
    this.cassette = normalizeCassette(doc);
    this.cassetteBytes = this.cassette.interactions.reduce(
      (n, i) => n + interactionBytes(i),
      0
    );
    this.nextSequence =
      this.cassette.interactions.reduce((m, i) => Math.max(m, i.sequence), 0) + 1;
  }

  /**
   * SS-2 upload/clear with the durable store (D-8). Order:
   * 1. bump the generation, so records still in flight for the old cassette
   *    are dropped when they finish;
   * 2. close the gate, so no append reaches the sink while the store swaps;
   * 3. wait for appends already handed to the sink;
   * 4. persist (replace/clear the durable cassette), then load it in memory,
   *    reset the session and bump the generation again, so a record that
   *    arrived during the swap is dropped too (it was numbered for the old
   *    cassette). Memory and disk can therefore never disagree.
   */
  async replaceCassette(doc: CassetteDocument, persist: () => Promise<void>): Promise<string> {
    while (this.cassetteGate) await this.cassetteGate;
    this.cassetteGeneration += 1;
    let release!: () => void;
    this.cassetteGate = new Promise<void>((r) => (release = r));
    try {
      await this.flushCassette();
      await persist();
      this.loadCassette(doc);
      await this.resetSession();
      this.cassetteGeneration += 1;
    } finally {
      this.cassetteGate = null;
      release();
    }
    return this.stateAuthority.cassetteSession().epoch;
  }

  /** Upload/import (already persisted by the caller). SS-2: resets the session. */
  async setCassette(doc: CassetteDocument) {
    this.cassetteGeneration += 1;
    this.loadCassette(doc);
    await this.resetSession();
    return this.stateAuthority.cassetteSession().epoch;
  }

  /** Clear (already persisted by the caller). SS-2: resets the session. */
  async clearCassette() {
    return this.setCassette(createEmptyCassette());
  }

  /** SS-2: INITIAL state, used occurrences and idempotency cache cleared; new epoch. */
  async resetCassetteSession() {
    return this.resetSession();
  }

  /**
   * SS-2 / SQ-5: a new session epoch. Replay state, the idempotency cache,
   * scenario states and sequence counters reset together. The journal does
   * not (CV-11); it is tagged with the owner epoch.
   */
  private async resetSession() {
    return this.stateAuthority.resetSession();
  }

  // ---- §14: journal, verify, scenarios, backup ----

  /** CV-8: the owner epoch the journal is tagged with. */
  get journalEpoch() {
    return this.sharedJournal.epoch;
  }

  /**
   * CV-1 / CV-8: hook the response so its journal entry is appended
   * before the response end flushes (awaited for Redis-backed journals).
   */
  private attachJournal(req: Request, res: ExpressResponse) {
    const ctx: JournalCtx = { matchedBy: 'miss', idempotentReplay: false, done: false };
    (res.locals as { mockoraJournal?: JournalCtx }).mockoraJournal = ctx;
    const end = res.end.bind(res) as (...args: unknown[]) => ExpressResponse;
    (res as unknown as { end: (...args: unknown[]) => ExpressResponse }).end = (...args: unknown[]) => {
      if (!ctx.done && !ctx.entry && !this.fencing) {
        ctx.done = true;
        if (this.sharedJournal.kind === 'redis') {
          void this.journalAppendAsync(req, ctx, res.statusCode).finally(() => end(...args));
          return res;
        }
        ctx.entry = this.journalAppendSync(req, ctx, res.statusCode);
      }
      return end(...args);
    };
    // a deliberately dropped connection (fault) still gets its entry
    res.once('close', () => {
      if (!ctx.done && !ctx.entry && !this.fencing) {
        ctx.done = true;
        void this.journalAppendAsync(req, ctx, res.headersSent ? res.statusCode : 0);
      }
    });
  }

  private captureOf(
    req: Request,
    ctx: JournalCtx,
    status: number,
    stream?: JournalEntry['stream']
  ): JournalCapture {
    return {
      method: req.method,
      originalUrl: req.originalUrl,
      headers: req.headers,
      body: rawBodyOf(req),
      matchedBy: ctx.matchedBy,
      matchedRouteId: ctx.matchedRouteId,
      idempotentReplay: ctx.idempotentReplay,
      status,
      stream
    };
  }

  private journalAppendSync(req: Request, ctx: JournalCtx, status: number, stream?: JournalEntry['stream']) {
    try {
      // Memory path stays synchronous for existing tests / desktop.
      const mem = this.sharedJournal.asMemoryJournal?.() ?? this.journal;
      return mem.append(this.captureOf(req, ctx, status, stream));
    } catch (err) {
      this.options.onWarning?.('journal_append_failed', (err as Error).message);
      return undefined;
    }
  }

  private async journalAppendAsync(
    req: Request,
    ctx: JournalCtx,
    status: number,
    stream?: JournalEntry['stream']
  ) {
    try {
      const entry = await this.sharedJournal.append(this.captureOf(req, ctx, status, stream));
      ctx.entry = entry;
      return entry;
    } catch (err) {
      this.options.onWarning?.('journal_append_failed', (err as Error).message);
      return undefined;
    }
  }

  /** CV-2 / RB-7. Throws VerifyInputError (400) or JournalEpochChangedError (409). */
  async verify(request: VerifyRequest): Promise<VerifyResult> {
    try {
      const r = await this.sharedJournal.verify(request);
      return {
        ...r,
        matches: r.matches.map(publicEntry),
        nearMisses: r.nearMisses.map((n) => ({ ...n, entry: publicEntry(n.entry) }))
      };
    } catch (err) {
      if (err instanceof AuthorityUnavailableError) throw err;
      throw err;
    }
  }

  /** CV-3 / RB-8. */
  async listRequests(filter: { unmatched?: boolean; matchedBy?: JournalMatchedBy; limit?: number; beforeSeq?: number } = {}) {
    const { entries, more } = await this.sharedJournal.page(filter);
    return {
      epoch: this.sharedJournal.epoch,
      epochStartedAt: new Date(this.sharedJournal.epochStartedAt).toISOString(),
      total: this.sharedJournal.size,
      bytes: this.sharedJournal.byteSize,
      requests: entries.map(publicEntry),
      /** D7: older matching entries remain (page with beforeSeq = requests[0].seq). */
      more
    };
  }

  /** CV-4 / CV-11 / RB-9: journal only; scenarios are untouched. */
  async resetJournal() {
    const { epoch } = await this.sharedJournal.reset();
    if (this.backup && this.sharedJournal.kind === 'memory') await this.backup.clearJournal();
    if (this.options.runtimeBackend && this.sharedJournal.kind === 'memory') {
      await this.options.runtimeBackend
        .writeMeta(this.environment.id, { epoch, startedAt: this.sharedJournal.epochStartedAt })
        .catch(() => undefined);
    }
    return { epoch };
  }

  /** SQ-5 / CV-11 / RB-9: scenarios (all or one) and sequences; journal untouched. */
  async resetScenarios(name?: string) {
    await this.stateAuthority.resetRouteState(name);
    if (this.backup && this.stateAuthority.kind === 'memory') {
      if (name) {
        const text = await this.stateAuthority.serialize();
        if (text !== null) await this.options.runtimeBackend!.writeState(this.environment.id, text);
      } else {
        await this.backup.clearState();
      }
    }
    return this.scenarioView();
  }

  /** SQ-6: positions and states for Studio. */
  async scenarioView() {
    return this.stateAuthority.scenarioView(this.environment.routes);
  }

  /** RB-3: flush the backup now (tests, shutdown). */
  async flushBackup() {
    await this.backup?.flush();
  }

  /**
   * §14.5 restore on start: journal entries come back as `restored: true`
   * with their epoch (RB-8); scenario/sequence positions only with
   * `restoreRuntimeState` (RB-6). Always a new epoch. RB-5: failures and
   * corrupt files never block the start.
   */
  private async restoreRuntime() {
    const backend = this.options.runtimeBackend;
    if (!backend) return;
    // Redis journal + authority are the live store; skip the 2s backup path.
    if (this.sharedJournal.kind === 'redis' && this.stateAuthority.kind === 'redis') return;
    const envId = this.environment.id;
    const warn = (code: string, message: string) => this.options.onWarning?.(code, message);
    try {
      const snap = await backend.load(envId);
      for (const w of snap.warnings) warn('backup_corrupt', w);
      if (this.sharedJournal.kind === 'memory') {
        if (snap.meta) this.sharedJournal.markPriorEpoch();
        if (snap.entries.length) this.journal.restore(snap.entries);
      }
      if (this.environment.restoreRuntimeState && snap.state && this.stateAuthority.kind === 'memory') {
        await this.stateAuthority.restore(snap.state);
      }
    } catch (err) {
      warn('backup_restore_failed', `runtime backup not restored: ${(err as Error).message}`);
    }
    try {
      await backend.writeMeta(envId, {
        epoch: this.sharedJournal.epoch,
        startedAt: this.sharedJournal.epochStartedAt
      });
      if (!this.environment.restoreRuntimeState) await backend.clearState(envId);
    } catch (err) {
      warn('backup_flush_failed', `runtime backup meta not written: ${(err as Error).message}`);
    }
    if (this.sharedJournal.kind !== 'memory') return;
    this.backup = new RuntimeBackupFlusher(
      backend,
      envId,
      this.journal,
      this.routeState,
      warn,
      this.options.backupIntervalMs
    );
    this.backup.start();
  }

  private async stopBackup() {
    const backup = this.backup;
    if (!backup) return;
    this.backup = null;
    backup.stop();
    await backup.flush();
  }

  private endStreams() {
    for (const stream of [...this.streams]) stream.end('server_stopping');
  }

  /** SS-3: wait for every pending durable append. */
  async flushCassette() {
    while (this.pendingAppends.size) {
      await Promise.allSettled([...this.pendingAppends]);
    }
  }

  private warn(code: CassetteWarning['code'], message: string) {
    this.options.onCassetteWarning?.({ environmentId: this.environment.id, code, message });
  }

  private limits(): CassetteLimits {
    return this.options.cassetteLimits ?? CASSETTE_LIMITS;
  }

  private redactParams() {
    return [...DEFAULT_REDACTED_QUERY_PARAMS, ...(this.options.redaction?.queryParams ?? [])];
  }

  private egressPolicy(): EgressPolicy {
    return this.options.egressPolicy?.() ?? OPEN_EGRESS;
  }

  private upstreamCtx(): UpstreamCtx {
    return {
      policy: this.egressPolicy(),
      timeoutMs: this.options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
      lookup: this.options.lookup,
      maxBodyBytes: this.options.upstreamMaxBytes ?? DEFAULT_UPSTREAM_MAX_BYTES
    };
  }

  /**
   * A4: in server mode an environment in RECORD or REPLAY answers only to a
   * caller holding its environment token. Checked before any body parsing or
   * upstream fetch. MOCK mode is unchanged. The token is stripped so it is
   * never forwarded upstream or stored.
   */
  private async envTokenGuard(req: Request, res: ExpressResponse, next: NextFunction) {
    const mode = this.environment.trafficMode ?? 'mock';
    if (!this.options.serverMode || mode === 'mock') return next();
    const presented = extractEnvToken(req);
    if (!presented) {
      res.status(401).json({
        error: 'Environment token required',
        hint: `Send X-Mockora-Env-Token (or Authorization: Bearer) for ${mode} mode`
      });
      return;
    }
    const verify = this.options.verifyEnvToken;
    const ok = verify ? await verify(presented.token) : false;
    if (!ok) {
      if (presented.via === 'bearer' && !req.headers[ENV_TOKEN_HEADER]) {
        res.status(401).json({ error: 'Environment token required' });
        return;
      }
      res.status(403).json({ error: 'Invalid environment token' });
      return;
    }
    delete req.headers[ENV_TOKEN_HEADER];
    if (presented.via === 'bearer') delete req.headers.authorization;
    next();
  }

  /** Server mode: file responses may only read inside fileRoot (A4 / SEC-1). */
  private async resolveFilePath(filePath: string): Promise<string> {
    if (!this.options.serverMode) return filePath;
    const root = this.options.fileRoot;
    if (!root) {
      throw Object.assign(
        new Error('File responses are disabled in server mode (set MOCKORA_FILE_ROOT)'),
        { status: 403 }
      );
    }
    const realRoot = await realpath(root);
    const inside = (p: string) => p === realRoot || p.startsWith(realRoot + nodePath.sep);
    // Lexical check first, so a path outside the root is refused (403) before
    // its existence can be probed; then the symlink-resolved check.
    const lexical = nodePath.resolve(realRoot, filePath);
    if (!inside(lexical)) {
      throw Object.assign(new Error('File path is outside MOCKORA_FILE_ROOT'), { status: 403 });
    }
    const real = await realpath(lexical);
    if (!inside(real)) {
      throw Object.assign(new Error('File path is outside MOCKORA_FILE_ROOT'), {
        status: 403
      });
    }
    return real;
  }


  get grpcPort() {
    return this.grpc?.port;
  }

  onLog(listener: LogListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getLogs() {
    return [...this.logs];
  }

  getBuckets() {
    return { ...this.bucketMirror };
  }

  private async seedBuckets(force: boolean) {
    const fromDefinition: Record<string, unknown> = {};
    for (const bucket of this.environment.data ?? []) {
      fromDefinition[bucket.id] = parseBucket(bucket.value);
    }
    await this.sharedBuckets.seed(fromDefinition, { force });
    this.bucketMirror = await this.sharedBuckets.snapshot();
  }

  private async refreshBucketMirror() {
    try {
      this.bucketMirror = await this.sharedBuckets.snapshot();
    } catch {
      /* keep last mirror on transient Redis errors during templates */
    }
  }

  private templateContext(req: Request) {
    return {
      query: req.query,
      body: req.body,
      headers: req.headers,
      params: req.params,
      method: req.method,
      path: req.path,
      data: { ...this.bucketMirror }
    };
  }

  /**
   * F2: secrets are removed when the entry is captured, before it is kept,
   * sent to a listener (Studio SSE) or read back by anyone.
   */
  private redactLogEntryAtCapture(entry: RequestLogEntry): RequestLogEntry {
    const r = this.options.redaction;
    const extras = [...(r?.requestHeaders ?? []), ...(r?.responseHeaders ?? [])];
    const params = this.redactParams();
    const query = entry.requestQuery;
    return {
      ...entry,
      path: redactQueryParamsIn(entry.path, params),
      requestHeaders: redactCapturedHeaders(entry.requestHeaders, extras),
      responseHeaders: redactCapturedHeaders(entry.responseHeaders, extras),
      ...(query && typeof query === 'object'
        ? {
            requestQuery: Object.fromEntries(
              Object.entries(query).map(([k, v]) => [k, params.some((p) => p.toLowerCase() === k.toLowerCase()) ? '[redacted]' : v])
            )
          }
        : {})
    };
  }

  private pushLog(captured: RequestLogEntry) {
    const entry = this.redactLogEntryAtCapture(captured);
    this.logs.unshift(entry);
    if (this.logs.length > 500) this.logs.length = 500;
    for (const listener of this.listeners) listener(entry);
  }

  private mountRoutes() {
    const prefix = escapeRouterText(normalizeBasePath(this.environment.endpointPrefix));
    // RP-1: one route the router cannot take is skipped and reported; it
    // never stops the rest of the environment from starting
    const skip = (route: RouteDefinition, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.skipped.push({ routeId: route.id, method: route.method, path: route.path, reason: 'invalid_route_path', message: message.slice(0, 300) });
      this.options.onWarning?.('invalid_route_path', `${route.method} ${route.path}: ${message.slice(0, 300)}`);
    };
    const mount = (route: RouteDefinition, register: () => void) => {
      try {
        register();
      } catch (err) {
        skip(route, err);
      }
    };

    for (const route of this.environment.routes.filter(
      (r) => r.enabled && r.type !== 'ws'
    )) {
      let fullPath: string;
      try {
        fullPath = `${prefix}${toRouterPath(route.path)}`;
      } catch (err) {
        skip(route, err);
        continue;
      }

      if (route.type === 'crud') {
        const listPath = fullPath;
        const itemPath = fullPath.endsWith('/')
          ? `${fullPath}:id`
          : `${fullPath}/:id`;
        const crudHandler = async (
          req: Request,
          res: ExpressResponse,
          next: NextFunction
        ) => {
          const started = Date.now();
          try {
            markJournal(res, { matchedBy: 'route', matchedRouteId: route.id });
            await this.applyEnvLatency();
            const response =
              selectResponse(req, route.responses) ?? route.responses[0];
            const bucketId = response?.databucketId || route.path.replace(/\W+/g, '_') || 'default';
            await this.sharedBuckets.ensureBucket(bucketId);
            const idParam = req.params.id;
            const result = await this.sharedBuckets.handle(bucketId, {
              method: req.method,
              id: Array.isArray(idParam) ? idParam[0] : idParam,
              body: req.body
            });
            await this.refreshBucketMirror();
            if (result.statusCode === 204) res.status(204).end();
            else res.status(result.statusCode).json(result.body);
            this.pushLog(
              this.buildLog({
                req,
                started,
                statusCode: result.statusCode || 204,
                matchedRouteId: route.id,
                matchedResponseId: response?.id,
                mode: 'crud',
                responseHeaders: { 'content-type': 'application/json' },
                responseBody: result.body
              })
            );
          } catch (error) {
            if (error instanceof AuthorityUnavailableError) {
              if (!res.headersSent) {
                res.setHeader('Retry-After', String(error.retryAfterSec));
                res.status(503).json({
                  error: 'Runtime state authority unavailable; retry shortly',
                  reason: 'authority_unavailable'
                });
              }
              return;
            }
            next(error);
          }
        };
        mount(route, () => {
          // both paths are checked before either is registered
          const probe = express.Router();
          probe.all(listPath, crudHandler);
          probe.all(itemPath, crudHandler);
          this.building.all(listPath, crudHandler);
          this.building.all(itemPath, crudHandler);
        });
        continue;
      }

      const method = route.method.toLowerCase();
      const handler = async (
        req: Request,
        res: ExpressResponse,
        next: NextFunction
      ) => {
        const started = Date.now();
        try {
          markJournal(res, { matchedBy: 'route', matchedRouteId: route.id });
          // SQ-7 / Q7: take the next response on arrival (authority may await Redis)
          const pick = await this.stateAuthority.pick(req, route);
          await this.applyEnvLatency();
          await this.handleHttpRoute(route, req, res, started, pick);
          void this.fireCallbacks(route);
        } catch (error) {
          if (error instanceof AuthorityUnavailableError) {
            if (!res.headersSent) {
              res.setHeader('Retry-After', String(error.retryAfterSec));
              res.status(503).json({
                error: 'Runtime state authority unavailable; retry shortly',
                reason: 'authority_unavailable'
              });
            }
            return;
          }
          if (error instanceof AuthorityEpochMismatchError) {
            if (!res.headersSent) {
              res.setHeader('Retry-After', '1');
              res.status(409).json({
                error: 'Session epoch changed; retry the request',
                reason: 'epoch_mismatch'
              });
            }
            return;
          }
          // M4: a route that cannot be sent (e.g. a bad header saved before
          // validation existed) answers with a logged JSON 500, never the
          // HTML error page
          if (res.headersSent) return next(error);
          const message = error instanceof Error ? error.message : String(error);
          const code = (error as { code?: string })?.code ?? '';
          const reason = /^ERR_(INVALID_HTTP_TOKEN|INVALID_CHAR|HTTP_INVALID_HEADER_VALUE)/.test(code) ? 'invalid_header' : 'route_error';
          for (const name of res.getHeaderNames()) res.removeHeader(name);
          const payload = { error: reason === 'invalid_header' ? 'The route has a header that cannot be sent' : 'The route failed', reason, detail: message.slice(0, 300) };
          res.status(500).json(payload);
          this.options.onWarning?.(reason, `${route.method} ${route.path}: ${message.slice(0, 300)}`);
          this.pushLog(
            this.buildLog({
              req,
              started,
              statusCode: 500,
              matchedRouteId: route.id,
              mode: 'static',
              responseHeaders: { 'content-type': 'application/json' },
              responseBody: payload,
              error: message.slice(0, 300)
            })
          );
        }
      };
      mount(route, () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const register = (this.building as any)[method];
        if (typeof register !== 'function') throw new Error(`Unsupported method ${route.method}`);
        register.call(this.building, fullPath, handler);
      });
    }

    // Protocol routes (GraphQL / SOAP) are mounted in mountProtocolRoutes()
  }

  private protocols() {
    return this.environment.protocols ?? createDefaultProtocols();
  }

  private mountProtocolRoutes() {
    const prefix = normalizeBasePath(this.environment.endpointPrefix);
    const protocols = this.protocols();

    if (protocols.graphql.enabled) {
      const gqlPath = `${prefix}${
        protocols.graphql.path.startsWith('/')
          ? protocols.graphql.path
          : `/${protocols.graphql.path}`
      }`;
      const gqlHandler = async (req: Request, res: ExpressResponse) => {
        const started = Date.now();
        markJournal(res, { matchedBy: 'route' });
        await this.applyEnvLatency();
        const input =
          req.method === 'GET'
            ? parseGraphQLGetQuery(req.query as Record<string, unknown>)
            : {
                query: (req.body as { query?: string })?.query,
                variables: (req.body as { variables?: Record<string, unknown> })
                  ?.variables,
                operationName: (req.body as { operationName?: string | null })
                  ?.operationName
              };
        const result = await executeGraphQLRequest(protocols.graphql, input);
        res.status(result.statusCode).json(result.body);
        this.pushLog(
          this.buildLog({
            req,
            started,
            statusCode: result.statusCode,
            matchedResponseId: result.matchedOperationId,
            mode: 'graphql',
            responseHeaders: { 'content-type': 'application/json' },
            responseBody: result.body
          })
        );
      };
      this.building.get(gqlPath, gqlHandler);
      this.building.post(gqlPath, gqlHandler);
    }

    if (protocols.soap.enabled) {
      const soapPath = `${prefix}${
        protocols.soap.path.startsWith('/')
          ? protocols.soap.path
          : `/${protocols.soap.path}`
      }`;
      this.building.get(soapPath, (req, res) => {
        if ('wsdl' in req.query || String(req.query.wsdl) === '' || req.query.wsdl === '1') {
          const wsdl = protocols.soap.wsdl?.trim();
          if (wsdl) {
            res.type('text/xml').send(wsdl);
            return;
          }
        }
        res.status(405).type('text/plain').send('SOAP endpoint expects POST');
      });
      this.building.post(soapPath, async (req, res) => {
        const started = Date.now();
        markJournal(res, { matchedBy: 'route' });
        await this.applyEnvLatency();
        const bodyXml =
          typeof req.body === 'string'
            ? req.body
            : Buffer.isBuffer(req.body)
              ? req.body.toString('utf8')
              : typeof req.body === 'object' && req.body
                ? String((req.body as { toString?: () => string }).toString?.() ?? '')
                : '';
        const soapActionHeader = req.header('SOAPAction') ?? req.header('soapaction');
        const result = handleSoapRequest(protocols.soap, {
          soapAction: soapActionHeader,
          bodyXml
        });
        res.status(result.statusCode).type(result.contentType).send(result.body);
        this.pushLog(
          this.buildLog({
            req,
            started,
            statusCode: result.statusCode,
            matchedResponseId: result.matchedOperationId,
            mode: 'soap',
            responseHeaders: { 'content-type': result.contentType },
            responseBody: result.body
          })
        );
      });
    }
  }

  private mountProxyFallback() {
    this.building.use(async (req, res) => {
      const started = Date.now();
      const mode = this.environment.trafficMode ?? 'mock';

      if (mode === 'record') {
        markJournal(res, { matchedBy: 'proxy' });
        await this.handleRecordFallback(req, res, started);
        return;
      }
      if (mode === 'replay') {
        await this.handleReplayFallback(req, res, started);
        return;
      }

      if (this.environment.proxy.enabled && this.environment.proxy.upstreamBaseUrl) {
        markJournal(res, { matchedBy: 'proxy' });
        try {
          let originalUrl = req.originalUrl;
          const basePath = normalizeBasePath(this.environment.endpointPrefix);
          if (this.environment.proxy.removePrefix && basePath && (originalUrl === basePath || originalUrl.startsWith(`${basePath}/`) || originalUrl.startsWith(`${basePath}?`))) {
            originalUrl = originalUrl.slice(basePath.length);
            (req as any).originalUrl = originalUrl || '/';
          }
          const upstream = await fetchUpstream(
            this.environment.proxy.upstreamBaseUrl,
            req,
            true,
            undefined,
            this.upstreamCtx()
          );
          this.sendRaw(res, upstream.statusCode, upstream.raw.headers, upstream.raw.body);
          this.pushLog(
            this.buildLog({
              req,
              started,
              statusCode: upstream.statusCode,
              mode: 'proxy',
              responseHeaders: upstream.headers,
              responseBody: upstream.body,
              upstream
            })
          );
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Proxy error';
          const status = upstreamErrorStatus(error);
          res.status(status).json(upstreamErrorBody(error, message));
          this.pushLog(
            this.buildLog({
              req,
              started,
              statusCode: status,
              mode: 'proxy',
              responseHeaders: { 'content-type': 'application/json' },
              responseBody: { error: message },
              error: message
            })
          );
          return;
        }
      }

      res.status(404).json({
        error: 'No route matched',
        method: req.method,
        path: req.path
      });
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: 404,
          mode: 'unhandled',
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: { error: 'No route matched' }
        })
      );
    });
  }

  private jsonError(
    req: Request,
    res: ExpressResponse,
    started: number,
    mode: 'record' | 'replay',
    status: number,
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {}
  ) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    res.status(status).json(body);
    this.pushLog(
      this.buildLog({
        req,
        started,
        statusCode: status,
        mode,
        // M7: lower-case names, like every other log entry (a miss must read as a miss)
        responseHeaders: { 'content-type': 'application/json', ...Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v])) },
        responseBody: body,
        error: typeof body.error === 'string' ? body.error : undefined
      })
    );
  }

  /** Durable append (A1) with SEC-4 caps; returns false when skipped. */
  private async appendInteraction(
    interaction: CassetteInteraction,
    generation: number
  ): Promise<'recorded' | 'skipped'> {
    // D-8: never append while an upload/clear swaps the durable cassette, and
    // check the generation at commit time (after the gate), not at arrival.
    while (this.cassetteGate) await this.cassetteGate;
    if (generation !== this.cassetteGeneration) return 'skipped';
    const limits = this.limits();
    const size = interactionBytes(interaction);
    if (this.cassette.interactions.length >= limits.maxEntries) {
      this.warn('cap_entries', `Cassette has ${limits.maxEntries} entries; not appending`);
      return 'skipped';
    }
    if (this.cassetteBytes + size > limits.maxCassetteBytes) {
      this.warn('cap_bytes', `Cassette would exceed ${limits.maxCassetteBytes} bytes; not appending`);
      return 'skipped';
    }
    // Keep memory sorted by sequence (records may complete out of order)
    const list = this.cassette.interactions;
    let at = list.length;
    while (at > 0 && list[at - 1]!.sequence > interaction.sequence) at -= 1;
    list.splice(at, 0, interaction);
    this.cassetteBytes += size;
    const sink = this.options.cassetteSink;
    if (!sink) return 'recorded';
    const p = sink.append(interaction).catch((err: unknown) => {
      this.warn(
        'append_failed',
        `Durable append failed for sequence ${interaction.sequence}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      throw err;
    });
    this.pendingAppends.add(p);
    try {
      await p;
      return 'recorded';
    } catch {
      return 'skipped';
    } finally {
      this.pendingAppends.delete(p);
    }
  }

  /**
   * RECORD (unmatched requests only): forward byte-exact to the target
   * through the egress policy, answer with the upstream response and append
   * one redacted entry. Sequence is assigned on ARRIVAL (A1); failures,
   * timeouts and SSE leave a gap and append nothing.
   */
  private async handleRecordFallback(req: Request, res: ExpressResponse, started: number) {
    const sequence = this.nextSequence++;
    const generation = this.cassetteGeneration;
    const target = (this.environment.cassetteTargetBaseUrl || '').trim();
    if (!target) {
      this.jsonError(req, res, started, 'record', 502, {
        error: 'Record mode requires cassetteTargetBaseUrl'
      });
      return;
    }
    const raw = rawBodyOf(req);
    let result;
    try {
      result = await forwardRequest({
        targetBaseUrl: target,
        path: req.originalUrl,
        method: req.method,
        headers: headersFromReq(req.headers),
        body: raw,
        policy: this.egressPolicy(),
        timeoutMs: this.options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
        lookup: this.options.lookup,
        dropRequestHeaders: [ENV_TOKEN_HEADER],
        streamEventStream: true,
        // D-11: SEC-4 body cap enforced while the body streams in
        maxBodyBytes: this.limits().maxBodyBytes
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Record upstream error';
      if (error instanceof UpstreamBodyTooLargeError) {
        this.warn('cap_body', `Upstream body over ${error.limit} bytes; aborted, not appended`);
        this.jsonError(
          req,
          res,
          started,
          'record',
          502,
          { error: message, reason: error.reason, limit: error.limit },
          { 'X-Mockora-Cassette': 'skipped' }
        );
        return;
      }
      this.jsonError(
        req,
        res,
        started,
        'record',
        upstreamErrorStatus(error),
        upstreamErrorBody(error, message)
      );
      return;
    }

    if (result.stream) {
      // RF-8: SSE is passed through, never recorded in v1
      this.warn('sse_not_recorded', `SSE response for ${req.method} ${req.path} passed through unrecorded`);
      res.status(result.status);
      for (const [k, v] of Object.entries(result.headers)) {
        res.setHeader(k, v.length === 1 ? v[0]! : v);
      }
      res.setHeader('X-Mockora-Cassette', 'not-recorded');
      res.flushHeaders();
      result.stream.pipe(res);
      req.on('close', () => result.stream?.destroy());
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: result.status,
          mode: 'record',
          responseHeaders: flattenHeaders(result.headers),
          responseBody: '<event-stream>',
          fault: 'sse-not-recorded'
        })
      );
      return;
    }

    // A8: store identity-encoded bodies; unknown/broken encodings stay raw
    const decoded = decodeContentEncoding(
      result.body,
      firstHeader(result.headers, 'content-encoding'),
      this.limits().maxBodyBytes
    );
    const clientHeaders: MultiHeaders = { ...result.headers };
    delete clientHeaders['content-length'];
    if (decoded.decoded) delete clientHeaders['content-encoding'];
    const clientBody = decoded.body;

    let outcome: 'recorded' | 'skipped' = 'skipped';
    if (clientBody.length > this.limits().maxBodyBytes) {
      this.warn('cap_body', `Response body over ${this.limits().maxBodyBytes} bytes; not appending`);
    } else {
      const redactParams = this.redactParams();
      const encoded = encodeBody(clientBody, decoded.rawEncoded);
      const idempotencyKey = getIdempotencyKey(headersFromReq(req.headers));
      const interaction: CassetteInteraction = {
        id: `txn_${String(sequence).padStart(5, '0')}`,
        sequence,
        state_required: '',
        state_next: `s${sequence}`,
        recordedAt: new Date().toISOString(),
        request: {
          method: req.method.toUpperCase(),
          path: normalizeRequestPath(req.originalUrl, redactParams),
          headers: captureRequestHeaders(headersFromReq(req.headers), this.options.redaction),
          body_hash: hashBody(raw, req.headers['content-type'], this.options.hashKey),
          ...(idempotencyKey ? { idempotencyKey } : {})
        },
        response: {
          status: result.status,
          headers: redactResponseHeaders(clientHeaders, this.options.redaction),
          ...encoded,
          ...(decoded.rawEncoded ? { rawEncoded: true } : {})
        }
      };
      outcome = await this.appendInteraction(interaction, generation);
    }

    res.setHeader('X-Mockora-Cassette', outcome);
    this.sendRaw(res, result.status, clientHeaders, clientBody);
    this.pushLog(
      this.buildLog({
        req,
        started,
        statusCode: result.status,
        mode: 'record',
        responseHeaders: flattenHeaders(clientHeaders),
        responseBody: logBody(clientHeaders, clientBody),
        upstream: { statusCode: result.status }
      })
    );
  }

  /** Write a recorded response: multi-value headers, decoded body, fresh length. */
  private sendInteraction(
    res: ExpressResponse,
    interaction: CassetteInteraction,
    extra: Record<string, string>
  ) {
    const headers: MultiHeaders = {};
    for (const [k, v] of Object.entries(interaction.response.headers)) {
      if (k === 'content-length' || k === 'transfer-encoding') continue;
      headers[k] = v;
    }
    for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = [v];
    const body = decodeBody(interaction.response);
    this.sendRaw(res, interaction.response.status, headers, body);
    return { headers, body };
  }

  /**
   * REPLAY (unmatched requests only), A3: idempotency check first, then
   * occurrence (default) or strict matching. A miss is a 404 with
   * failedChecks and X-Mockora-Cassette: miss, distinct from a recorded 404.
   */
  private async handleReplayFallback(req: Request, res: ExpressResponse, started: number) {
    const method = req.method.toUpperCase();
    const path = normalizeRequestPath(req.originalUrl, this.redactParams());
    const bodyHash = hashBody(rawBodyOf(req), req.headers['content-type'], this.options.hashKey);
    const idemKey = getIdempotencyKey(headersFromReq(req.headers));
    const scope = idemKey
      ? this.stateAuthority.cassetteSession().idempotencyScope(method, path, idemKey)
      : null;

    let result;
    try {
      result = await this.stateAuthority.consumeReplay({
        doc: this.cassette,
        req: { method, path, bodyHash },
        mode: this.environment.cassetteMatchMode ?? 'occurrence',
        idempotencyScope: scope,
        idempotencyBodyHash: bodyHash
      });
    } catch (error) {
      if (error instanceof AuthorityUnavailableError) {
        res.setHeader('Retry-After', String(error.retryAfterSec));
        res.status(503).json({
          error: 'Runtime state authority unavailable; retry shortly',
          reason: 'authority_unavailable'
        });
        return;
      }
      if (error instanceof AuthorityEpochMismatchError) {
        res.setHeader('Retry-After', '1');
        res.status(409).json({
          error: 'Session epoch changed; retry the request',
          reason: 'epoch_mismatch'
        });
        return;
      }
      throw error;
    }

    if (result.kind === 'idempotency_conflict') {
      this.jsonError(req, res, started, 'replay', 422, {
        error: 'Idempotency-Key reused with a different request body',
        key: idemKey
      });
      return;
    }
    if (result.kind === 'miss') {
      this.jsonError(
        req,
        res,
        started,
        'replay',
        404,
        {
          error: 'No cassette interaction matched',
          failedChecks: result.failedChecks,
          method,
          path
        },
        { 'X-Mockora-Cassette': 'miss' }
      );
      return;
    }

    markJournal(res, { matchedBy: 'cassette', idempotentReplay: Boolean(result.idempotent) });
    const extra: Record<string, string> = { 'X-Mockora-Cassette': 'hit' };
    if (result.idempotent) extra['X-Idempotent-Replay'] = 'true';
    const sent = this.sendInteraction(res, result.interaction, extra);
    this.pushLog(
      this.buildLog({
        req,
        started,
        statusCode: result.interaction.response.status,
        mode: 'replay',
        responseHeaders: flattenHeaders(sent.headers),
        responseBody: logBody(sent.headers, sent.body),
        ...(result.idempotent ? { fault: 'idempotent-replay' as const } : {})
      })
    );
  }

  private async applyEnvLatency() {
    if (this.environment.latencyMs > 0) await sleep(this.environment.latencyMs);
  }

  private async fireCallbacks(route: RouteDefinition) {
    const callbacks = this.environment.callbacks.filter((c) => c.enabled);
    for (const cb of callbacks) {
      void this.invokeCallback(cb, route);
    }
  }

  private async invokeCallback(cb: CallbackDefinition, route: RouteDefinition) {
    if (cb.delayMs) await sleep(cb.delayMs);
    const method = cb.method === 'WS' ? 'POST' : cb.method;
    const started = Date.now();
    const body =
      method === 'GET' || method === 'HEAD'
        ? undefined
        : Buffer.from(
            renderTemplate(cb.body, {
              route: route.path,
              method: route.method,
              now: new Date().toISOString()
            }),
            'utf8'
          );
    let statusCode = 0;
    let error: string | undefined;
    let responseHeaders: Record<string, string> = {};
    try {
      const result = await forwardRequest({
        targetBaseUrl: cb.uri,
        path: '',
        method,
        headers: headersToRecord(cb.headers),
        body,
        policy: this.egressPolicy(),
        timeoutMs: this.options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
        lookup: this.options.lookup,
        // the callback response is discarded; never buffer much of it
        maxBodyBytes: 64 * 1024
      });
      statusCode = result.status;
      responseHeaders = flattenHeaders(result.headers);
      if (statusCode >= 300 && statusCode < 400) {
        // N-11: redirects are never followed (SSRF: the Location target has
        // not been through the egress policy). Surface it instead.
        const location = firstHeader(result.headers, 'location');
        error = `redirect_not_followed: upstream answered ${statusCode}${location ? ` Location ${location}` : ''}; point the callback at the final URL`;
      } else if (statusCode >= 400) {
        error = `upstream_status: upstream answered ${statusCode}`;
      }
    } catch (err) {
      // callbacks stay best-effort (egress denials included), but never silent
      const message = err instanceof Error ? err.message : String(err);
      error = err instanceof EgressDeniedError ? `egress_denied (${err.reason}): ${message}` : message;
    }
    if (error) this.options.onWarning?.('callback_failed', `Callback "${cb.name || cb.id}" to ${cb.uri} failed: ${error}`);
    // N-11: every delivery (ok or not) lands in the request log as mode
    // "callback", so Studio's Logs panel and GET /logs show failures.
    this.pushLog({
      id: crypto.randomUUID(),
      environmentId: this.environment.id,
      timestamp: new Date().toISOString(),
      method,
      path: cb.uri,
      statusCode,
      durationMs: Date.now() - started,
      matchedRouteId: route.id,
      mode: 'callback',
      requestHeaders: headersToRecord(cb.headers),
      requestBody: body?.toString('utf8'),
      responseHeaders,
      upstream: { statusCode, ...(error ? { error } : {}) },
      ...(error ? { error } : {})
    });
  }

  private async handleHttpRoute(
    route: RouteDefinition,
    req: Request,
    res: ExpressResponse,
    started: number,
    pick?: Awaited<ReturnType<RuntimeStateAuthority['pick']>>
  ) {
    pick = pick ?? (await this.stateAuthority.pick(req, route));
    if (pick.kind === 'exhausted') {
      // SQ-2 / Q3
      const body = { error: 'Sequence exhausted', reason: 'sequence_exhausted', routeId: route.id };
      res.status(404).json(body);
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: 404,
          matchedRouteId: route.id,
          mode: 'static',
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: body,
          error: 'sequence_exhausted'
        })
      );
      return;
    }
    const response = pick.kind === 'response' ? pick.response : null;
    if (!response) {
      res.status(500).json({ error: 'No response configured' });
      return;
    }
    if (pick.kind === 'response' && pick.position !== undefined) {
      res.setHeader('X-Mockora-Sequence', String(pick.position));
    }

    // env-level headers (L15: duplicate rows are separate header lines)
    for (const [k, v] of Object.entries(headersToMulti(this.environment.headers))) res.setHeader(k, v);

    if (response.latencyMs) await sleep(response.latencyMs);

    // ED-3: a handler mode with nothing configured is an error, never the hidden body
    const misconfigured =
      response.mode === 'file' && !response.filePath?.trim()
        ? 'File response has no file path configured'
        : response.mode === 'script' && !response.script?.source?.trim()
          ? 'Script response has no handler code'
          : response.mode === 'forward-mutate' &&
              (!response.forwardMutate?.originBaseUrl?.trim() ||
                !response.forwardMutate?.script?.source?.trim())
            ? 'Forward-mutate response needs an origin URL and handler code'
            : null;
    if (misconfigured) {
      res.status(500).json({ error: misconfigured });
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: 500,
          matchedRouteId: route.id,
          matchedResponseId: response.id,
          mode: response.mode,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: { error: misconfigured },
          error: misconfigured
        })
      );
      return;
    }

    if (response.mode === 'file' && response.filePath) {
      try {
        const content = await readFile(await this.resolveFilePath(response.filePath));
        const headers = headersToRecord(response.headers);
        this.sendResult(res, response.statusCode, headers, content);
        this.pushLog(
          this.buildLog({
            req,
            started,
            statusCode: response.statusCode,
            matchedRouteId: route.id,
            matchedResponseId: response.id,
            mode: 'file',
            responseHeaders: headers,
            responseBody: `<file:${response.filePath}>`
          })
        );
      } catch (error) {
        // D-10: a refused file (server mode without MOCKORA_FILE_ROOT, or a
        // path outside it) is a 403 with a clear reason, not a 500.
        const status = (error as { status?: number }).status === 403 ? 403 : 500;
        const message = error instanceof Error ? error.message : 'File error';
        const body =
          status === 403 ? { error: message, reason: 'file_access_denied' } : { error: message };
        res.status(status).json(body);
        this.pushLog(
          this.buildLog({
            req,
            started,
            statusCode: status,
            matchedRouteId: route.id,
            matchedResponseId: response.id,
            mode: 'file',
            responseHeaders: { 'content-type': 'application/json' },
            responseBody: body,
            error: message
          })
        );
      }
      return;
    }

    if (response.mode === 'sse') {
      await this.runSse(route, response, req, res, started);
      return;
    }

    if (response.mode === 'script' && response.script) {
      await this.runScriptResponse(route, response, req, res, started);
      return;
    }

    if (response.mode === 'forward-mutate' && response.forwardMutate) {
      await this.runForwardMutate(route, response, req, res, started);
      return;
    }

    // static (default). BF-5: the rendered body goes out byte-for-byte
    // (whitespace and key order kept) whatever the editor's bodyFormat; JSON
    // is parsed only for the request log.
    if (this.sharedBuckets.kind === 'redis') await this.refreshBucketMirror();
    const rendered = renderTemplate(response.body, this.templateContext(req));
    const headers = headersToMulti(response.headers);
    // L16: no Content-Type row → the editor's body format decides (not text/html)
    const implied = response.bodyFormat ? IMPLIED_CONTENT_TYPE[response.bodyFormat] : undefined;
    if (implied && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = implied;
    let body: unknown = rendered;
    const ctValue = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    const ct = Array.isArray(ctValue) ? ctValue[0] : ctValue;
    if ((ct ?? '').includes('application/json')) {
      try {
        body = JSON.parse(rendered);
      } catch {
        body = rendered;
      }
    }
    this.sendResult(res, response.statusCode, headers, rendered);
    this.pushLog(
      this.buildLog({
        req,
        started,
        statusCode: response.statusCode,
        matchedRouteId: route.id,
        matchedResponseId: response.id,
        mode: 'static',
        responseHeaders: headers,
        responseBody: body
      })
    );
  }

  /**
   * SE-1..SE-10: an SSE response. Headers go out at once (no buffering),
   * events follow with their delays, keep-alive comments every 15 s. Resume
   * follows SE-5 (rev 9); deliberate drops (SE-4) end without a final event.
   * One journal entry per stream: appended at open, updated at close.
   */
  private async runSse(
    route: RouteDefinition,
    response: RouteResponse,
    req: Request,
    res: ExpressResponse,
    started: number
  ) {
    const config = response.sse ?? { source: 'events' as const, events: [], afterLast: 'close' as const };
    let acquired = false;
    try {
      const admit = await this.sharedSseGate.tryAcquire(this.sseLimits.maxConcurrentStreams);
      if (admit === 'limit') {
        // SE-7 / E5 (cluster-wide when Redis-backed)
        res.setHeader('Retry-After', '2');
        res.status(503).json({
          error: 'Too many open streams',
          reason: 'stream_limit',
          limit: this.sseLimits.maxConcurrentStreams
        });
        return;
      }
      acquired = true;
    } catch (error) {
      if (error instanceof AuthorityUnavailableError) {
        res.setHeader('Retry-After', String(error.retryAfterSec));
        res.status(503).json({
          error: 'Runtime state authority unavailable; retry shortly',
          reason: 'authority_unavailable'
        });
        return;
      }
      throw error;
    }
    let epoch: string;
    try {
      // Fresh Redis epoch so Last-Event-ID resume sees peer-pod session resets
      epoch = await this.stateAuthority.cassetteEpoch();
    } catch (error) {
      if (acquired) void this.sharedSseGate.release().catch(() => undefined);
      if (error instanceof AuthorityUnavailableError) {
        res.setHeader('Retry-After', String(error.retryAfterSec));
        res.status(503).json({
          error: 'Runtime state authority unavailable; retry shortly',
          reason: 'authority_unavailable'
        });
        return;
      }
      throw error;
    }
    const events = config.events ?? [];
    const lastEventId = req.header('last-event-id') ?? undefined;
    const start = config.source === 'script' ? { kind: 'fresh' as const, index: 0 as const } : resolveSseStart(lastEventId, events, epoch);
    const stream = new SseStream(res, this.sseLimits);
    this.streams.add(stream);
    const ctx = journalCtx(res);
    const headers = headersToRecord(response.headers.filter((h) => h.key.toLowerCase() !== 'content-type'));
    stream.open(headers);
    // SE-10: the stream's journal entry exists from the moment it opens
    if (ctx && !this.fencing) {
      ctx.done = true;
      ctx.entry = await this.journalAppendAsync(req, ctx, 200, { open: true, events: 0 });
    }
    this.pushLog(
      this.buildLog({
        req,
        started,
        statusCode: 200,
        matchedRouteId: route.id,
        matchedResponseId: response.id,
        mode: 'sse',
        responseHeaders: { 'content-type': 'text/event-stream' },
        responseBody: `<sse ${config.source}${start.kind === 'resume' ? ` resume@${start.index}` : ''}>`
      })
    );
    const closed = new Promise<void>((resolve) =>
      stream.onEnd((reason) => {
        this.streams.delete(stream);
        if (acquired) {
          acquired = false;
          void this.sharedSseGate.release().catch(() => undefined);
        }
        if (ctx?.entry) {
          void this.sharedJournal.update(ctx.entry, {
            stream: { open: false, events: stream.events, endReason: reason }
          });
        }
        if (reason === 'backpressure') {
          this.options.onWarning?.('sse_backpressure', `SSE stream on ${route.path} dropped: client not reading (1 MB buffer full)`);
        }
        resolve();
      })
    );
    if (start.kind === 'reset') {
      // E11 / E12 / E15
      stream.control('mockora-reset', { reason: start.reason, epoch, lastEventId });
    }
    if (config.source === 'script') {
      const source = response.script?.source ?? '';
      if (!source.trim()) {
        stream.end('script_error');
        return;
      }
      const run = executeStreamingHandler(
        source,
        this.toEvent(req),
        { environmentId: this.environment.id, routeId: route.id },
        { send: (ev) => stream.send({ ...ev, id: ev.id ?? `${epoch}.${stream.events}` }) },
        this.sseLimits.scriptIdleMs
      );
      void closed.then(() => run.stop());
      try {
        await run.done;
        stream.end(stream.closed ? (stream.endReason ?? 'completed') : 'completed');
      } catch (err) {
        stream.end(err instanceof ScriptTimeoutError ? 'script_timeout' : 'script_error');
      }
      return;
    }
    const dropAfter = config.dropAfter ?? null;
    for (let index = start.index; index < events.length; index += 1) {
      const event = events[index]!;
      const wait = delayFor(event, config);
      if (wait > 0) {
        await Promise.race([sleep(wait), closed]);
      }
      if (stream.closed) return;
      if (this.sharedBuckets.kind === 'redis') await this.refreshBucketMirror();
      const data = renderTemplate(event.data ?? '', this.templateContext(req));
      if (!stream.send({ id: sseEventId(event, epoch, index), event: event.event, retry: event.retry, data })) return;
      if (dropAfter !== null && index + 1 === dropAfter) {
        // SE-4 / E3 / E13: no final event; the index stays valid for resume
        stream.drop('dropped');
        return;
      }
    }
    if (stream.closed) return;
    if (config.afterLast === 'keep-open') {
      await closed; // heartbeats only, until the client leaves or a cap hits
      return;
    }
    stream.end('completed');
  }

  private async runScriptResponse(
    route: RouteDefinition,
    response: RouteResponse,
    req: Request,
    res: ExpressResponse,
    started: number
  ) {
    try {
      const result = await executeHandler(response.script!.source, this.toEvent(req), {
        environmentId: this.environment.id,
        routeId: route.id
      });
      // A7 / ED-1: defaults come from the handler result only (200 + derived type)
      const status = result.statusCode ?? 200;
      const headers = withDerivedContentType(result.headers ?? {}, result.body);
      this.sendResult(res, status, headers, result.body);
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: status,
          matchedRouteId: route.id,
          matchedResponseId: response.id,
          mode: 'script',
          responseHeaders: headers,
          responseBody: result.body
        })
      );
    } catch (error) {
      await this.handleScriptError(error, route, response, req, res, started, 'script');
    }
  }

  private async runForwardMutate(
    route: RouteDefinition,
    response: RouteResponse,
    req: Request,
    res: ExpressResponse,
    started: number
  ) {
    const fm = response.forwardMutate!;
    let upstream: UpstreamResponse | undefined;
    let upstreamError: string | undefined;
    try {
      upstream = await fetchUpstream(
        fm.originBaseUrl,
        req,
        fm.forwardHeaders ?? true,
        fm.originPath,
        this.upstreamCtx()
      );
    } catch (error) {
      upstreamError = error instanceof Error ? error.message : 'Upstream failed';
      // D-9 / D-11: a policy refusal or an over-cap body is answered directly
      // with its reason; the handler never runs on a request we refused.
      if (error instanceof EgressDeniedError || error instanceof UpstreamBodyTooLargeError) {
        const status = upstreamErrorStatus(error);
        const body = upstreamErrorBody(error, upstreamError);
        res.status(status).json(body);
        this.pushLog(
          this.buildLog({
            req,
            started,
            statusCode: status,
            matchedRouteId: route.id,
            matchedResponseId: response.id,
            mode: 'forward-mutate',
            responseHeaders: { 'content-type': 'application/json' },
            responseBody: body,
            error: upstreamError
          })
        );
        return;
      }
    }

    if (fm.faults?.dropConnection) {
      res.destroy();
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: 0,
          matchedRouteId: route.id,
          matchedResponseId: response.id,
          mode: 'forward-mutate',
          responseHeaders: {},
          upstream,
          fault: 'dropConnection',
          error: upstreamError
        })
      );
      return;
    }
    if (fm.faults?.delayMs) await sleep(fm.faults.delayMs);
    if (fm.faults?.timeoutMs) {
      await sleep(fm.faults.timeoutMs);
      res.destroy();
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: 0,
          matchedRouteId: route.id,
          matchedResponseId: response.id,
          mode: 'forward-mutate',
          responseHeaders: {},
          upstream,
          fault: 'timeout',
          error: upstreamError
        })
      );
      return;
    }

    try {
      const result = await executeHandler(fm.script.source, this.toEvent(req), {
        environmentId: this.environment.id,
        routeId: route.id,
        upstreamResponse: upstream
      });
      const status = result.statusCode ?? upstream?.statusCode ?? 502;
      // ED-1: never fall back to the hidden static headers
      const headers = withDerivedContentType(
        result.headers ?? upstream?.headers ?? {},
        result.body ?? upstream?.body
      );
      this.sendResult(res, status, headers, result.body ?? upstream?.body);
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: status,
          matchedRouteId: route.id,
          matchedResponseId: response.id,
          mode: 'forward-mutate',
          responseHeaders: headers,
          responseBody: result.body ?? upstream?.body,
          upstream: upstream
            ? {
                statusCode: upstream.statusCode,
                body: upstream.body,
                error: upstreamError
              }
            : { statusCode: 0, error: upstreamError }
        })
      );
    } catch (error) {
      await this.handleScriptError(
        error,
        route,
        response,
        req,
        res,
        started,
        'forward-mutate',
        upstream
      );
    }
  }

  private async handleScriptError(
    error: unknown,
    route: RouteDefinition,
    response: RouteResponse,
    req: Request,
    res: ExpressResponse,
    started: number,
    mode: 'script' | 'forward-mutate',
    upstream?: UpstreamResponse
  ) {
    if (error instanceof ScriptTimeoutError) {
      res.destroy();
      this.pushLog(
        this.buildLog({
          req,
          started,
          statusCode: 0,
          matchedRouteId: route.id,
          matchedResponseId: response.id,
          mode,
          responseHeaders: {},
          upstream: upstream
            ? { statusCode: upstream.statusCode, body: upstream.body }
            : undefined,
          fault: 'timeout',
          error: error.message
        })
      );
      return;
    }
    const message = error instanceof Error ? error.message : 'Handler error';
    res.status(500).json({ error: message });
    this.pushLog(
      this.buildLog({
        req,
        started,
        statusCode: 500,
        matchedRouteId: route.id,
        matchedResponseId: response.id,
        mode,
        responseHeaders: { 'content-type': 'application/json' },
        responseBody: { error: message },
        error: message,
        upstream: upstream
          ? { statusCode: upstream.statusCode, body: upstream.body }
          : undefined
      })
    );
  }

  private toEvent(req: Request): HandlerEvent {
    return {
      method: req.method,
      path: req.path,
      headers: headersFromReq(req.headers),
      query: req.query as Record<string, unknown>,
      body: req.body,
      params: req.params as Record<string, string>
    };
  }

  private sendResult(
    res: ExpressResponse,
    statusCode: number,
    headers: Record<string, string | string[]>,
    body: unknown
  ) {
    let hasType = false;
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'content-length') continue;
      if (key.toLowerCase() === 'content-type') hasType = true;
      res.setHeader(key, value);
    }
    if (body === undefined || body === null) {
      res.status(statusCode).end();
      return;
    }
    // L17: a configured Content-Type goes out exactly as written (Express
    // would append "; charset=utf-8" to string bodies)
    if (typeof body === 'string' && hasType) {
      const bytes = Buffer.from(body, 'utf8');
      res.status(statusCode);
      res.setHeader('content-length', String(bytes.length));
      res.end(res.req?.method === 'HEAD' ? undefined : bytes);
      return;
    }
    if (Buffer.isBuffer(body)) {
      res.status(statusCode).send(body);
      return;
    }
    if (typeof body === 'string') {
      res.status(statusCode).send(body);
      return;
    }
    res.status(statusCode).json(body);
  }

  /** Send upstream bytes as-is with multi-value headers; length recomputed. */
  private sendRaw(
    res: ExpressResponse,
    statusCode: number,
    headers: MultiHeaders,
    body: Buffer
  ) {
    for (const [key, values] of Object.entries(headers)) {
      const k = key.toLowerCase();
      if (k === 'content-length' || k === 'transfer-encoding') continue;
      res.setHeader(key, values.length === 1 ? values[0]! : values);
    }
    res.status(statusCode);
    res.setHeader('content-length', String(body.length));
    res.end(body);
  }

  private buildLog(input: {
    req: Request;
    started: number;
    statusCode: number;
    matchedRouteId?: string;
    matchedResponseId?: string;
    mode?: RequestLogEntry['mode'];
    responseHeaders: Record<string, string | number | string[] | undefined>;
    responseBody?: unknown;
    upstream?: RequestLogEntry['upstream'];
    fault?: string;
    error?: string;
  }): RequestLogEntry {
    return {
      id: crypto.randomUUID(),
      environmentId: this.environment.id,
      timestamp: new Date().toISOString(),
      method: input.req.method,
      path: input.req.originalUrl,
      statusCode: input.statusCode,
      durationMs: Date.now() - input.started,
      matchedRouteId: input.matchedRouteId,
      matchedResponseId: input.matchedResponseId,
      mode: input.mode,
      requestHeaders: headersFromReq(input.req.headers),
      requestQuery: input.req.query as Record<string, unknown>,
      requestBody: input.req.body,
      responseHeaders: input.responseHeaders,
      responseBody: input.responseBody,
      upstream: input.upstream,
      fault: input.fault,
      error: input.error
    };
  }

  async start(): Promise<void> {
    if (this.server) return;
    await this.restoreRuntime();
    const port = this.environment.port;
    const bind = resolveBindHost(this.environment.hostname, this.options);
    const host = bind.host;
    if (bind.overridden) {
      this.options.onWarning?.(
        'bind_loopback',
        `Local/desktop mode: ${this.environment.name} binds 127.0.0.1 instead of ${
          this.environment.hostname || '0.0.0.0'
        } (set MOCKORA_DESKTOP_ALLOW_LAN=1 to expose it on the network)`
      );
    }
    this.boundHost = host;

    if (this.environment.tls.enabled) {
      if (!this.environment.tls.certPath || !this.environment.tls.keyPath) {
        throw new Error('TLS enabled but certPath/keyPath missing');
      }
      const [cert, key] = await Promise.all([
        readFile(this.environment.tls.certPath),
        readFile(this.environment.tls.keyPath)
      ]);
      this.server = createHttpsServer(
        {
          cert,
          key,
          passphrase: this.environment.tls.passphrase
        },
        this.app
      );
    } else {
      this.server = createHttpServer(this.app);
    }

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (request, socket, head) => {
      const url = request.url?.split('?')[0] ?? '';
      const prefix = normalizeBasePath(this.environment.endpointPrefix);
      const route = this.environment.routes.find((r) => {
        if (!r.enabled || r.type !== 'ws') return false;
        const full = `${prefix}${r.path.startsWith('/') ? r.path : `/${r.path}`}`;
        return full === url;
      });
      if (!route) {
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(request, socket, head, (ws) => {
        const started = Date.now();
        const response =
          route.responses.find((r) => r.isDefault) ?? route.responses[0];
        const payload = response
          ? renderTemplate(response.body, {
              query: {},
              body: null,
              headers: request.headers,
              params: {},
              method: 'WS',
              path: url,
              data: this.getBuckets()
            })
          : '{"ok":true}';

        ws.send(payload);
        this.pushLog({
          id: crypto.randomUUID(),
          environmentId: this.environment.id,
          timestamp: new Date().toISOString(),
          method: 'WS',
          path: url,
          statusCode: 101,
          durationMs: Date.now() - started,
          matchedRouteId: route.id,
          matchedResponseId: response?.id,
          mode: 'ws',
          requestHeaders: request.headers as Record<string, string | string[] | undefined>,
          responseHeaders: { upgrade: 'websocket' },
          responseBody: payload
        });

        const interval = route.wsStreamingIntervalMs ?? 0;
        let timer: NodeJS.Timeout | null = null;
        if (interval > 0) {
          timer = setInterval(() => {
            if (ws.readyState === ws.OPEN) {
              ws.send(
                renderTemplate(response?.body ?? '{"tick":true}', {
                  now: new Date().toISOString(),
                  data: this.getBuckets()
                })
              );
            }
          }, interval);
        }
        ws.on('close', () => {
          if (timer) clearInterval(timer);
        });
        ws.on('message', (data) => {
          // echo helper for debugging
          if (ws.readyState === ws.OPEN) {
            ws.send(String(data));
          }
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.listen(port, host, () => resolve());
      this.server!.on('error', reject);
    });

    try {
      this.grpc = await startGrpcServer({ ...this.environment, hostname: host }, (info) => {
        this.pushLog({
          id: crypto.randomUUID(),
          environmentId: this.environment.id,
          timestamp: new Date().toISOString(),
          method: 'GRPC',
          path: `/${info.service}/${info.method}`,
          statusCode: 0,
          durationMs: 0,
          matchedResponseId: info.matchedMethodId,
          mode: 'grpc',
          requestHeaders: {},
          requestBody: info.request,
          responseHeaders: {},
          responseBody: info.response
        });
      });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  /**
   * Stop listening.
   *
   * `fenced` (A2 self-fence; SS-3 / N-5) drains instead of resetting:
   * 1. stop accepting new connections and mark the server fencing, so any
   *    request still arriving on a kept-alive socket gets 503 not_owner;
   * 2. in-flight requests that have not started their response get an HTTP
   *    503 + Retry-After: 2 + Connection: close (never a TCP reset);
   * 3. responses already streaming get up to `drainMs` to finish, then are
   *    ended cleanly (res.end, a complete HTTP message);
   * 4. only idle connections are closed; nothing calls closeAllConnections().
   *
   * A plain stop (user stop, shutdown, restart) keeps the old behaviour and
   * force-closes keep-alive sockets so it never hangs.
   */
  async stop(opts: { fenced?: boolean; drainMs?: number } = {}): Promise<void> {
    if (opts.fenced) {
      this.fencing = true;
      this.endStreams();
      await this.drainFenced(opts.drainMs ?? 1_000);
      await this.stopBackup();
      return;
    }
    this.endStreams();
    // RB-3: flush on a clean shutdown
    await this.stopBackup();
    // SS-3: never drop an acknowledged append
    await this.flushCassette();
    if (this.grpc) {
      const grpc = this.grpc;
      this.grpc = null;
      await grpc.stop().catch(() => undefined);
    }
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.closeWebSockets(false);
    // Node 18+: force-close keep-alive HTTP sockets (otherwise stop can hang)
    const forceful = server as typeof server & {
      closeAllConnections?: () => void;
      closeIdleConnections?: () => void;
    };
    try {
      forceful.closeIdleConnections?.();
      forceful.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private closeWebSockets(graceful: boolean) {
    if (!this.wss) return;
    for (const client of this.wss.clients) {
      try {
        // fenced: a close frame (1012 service restart) instead of a reset
        if (graceful) client.close(1012, 'not_owner');
        else client.terminate();
      } catch {
        /* ignore */
      }
    }
    this.wss.close();
    this.wss = null;
  }

  /** SS-3 / N-5: graceful self-fence (see stop()). */
  private async drainFenced(drainMs: number) {
    this.fencing = true;
    const server = this.server as (NonNullable<typeof this.server> & { closeIdleConnections?: () => void }) | null;
    this.server = null;
    let closed = !server;
    server?.close(() => (closed = true));
    const idle = () => {
      try {
        server?.closeIdleConnections?.();
      } catch {
        /* ignore */
      }
    };
    for (const res of [...this.inflight]) {
      if (!res.headersSent) answerNotOwner(res, true);
    }
    idle();
    this.closeWebSockets(true);
    if (this.grpc) {
      const grpc = this.grpc;
      this.grpc = null;
      await grpc.stop().catch(() => undefined);
    }
    const until = Date.now() + drainMs;
    while (this.inflight.size && Date.now() < until) {
      await sleep(20);
      idle();
    }
    for (const res of [...this.inflight]) {
      // a response still streaming past the drain budget is ended cleanly
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    // SS-3: never drop an acknowledged append (the fence token rejects any
    // append a newer owner has superseded)
    await this.flushCassette();
    // in-flight sockets were told Connection: close; idle ones close now
    const grace = Date.now() + 1_000;
    while (!closed && Date.now() < grace) {
      idle();
      await sleep(20);
    }
  }

  get isRunning() {
    return this.server !== null;
  }

  /** N-5: responses currently in flight (tests / drain). */
  get inflightCount() {
    return this.inflight.size;
  }

  /** D-2: the address the HTTP listener is bound to (null when stopped). */
  get bindAddress(): string | null {
    return this.server ? this.boundHost : null;
  }
}
