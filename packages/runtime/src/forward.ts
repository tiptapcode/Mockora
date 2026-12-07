import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import zlib from 'node:zlib';
import {
  resolveEgressTarget,
  type EgressPolicy,
  type LookupFn
} from './egress.js';

/** RF-6: hop-by-hop headers are never forwarded in either direction. */
export const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'trailers',
  'upgrade',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'host',
  'content-length'
];

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
/** D-11: default cap on an upstream body read by proxy / forward-mutate (SEC-4 size). */
export const DEFAULT_UPSTREAM_MAX_BYTES = 5 * 1024 * 1024;

export class UpstreamTimeoutError extends Error {
  readonly status = 504;
  constructor(ms: number) {
    super(`Upstream did not respond within ${ms} ms`);
    this.name = 'UpstreamTimeoutError';
  }
}

/**
 * D-11 / SEC-4: the upstream body exceeded the cap. Raised while streaming
 * (or from Content-Length) and the upstream socket is destroyed, so no more
 * than `limit` bytes are ever held in memory.
 */
export class UpstreamBodyTooLargeError extends Error {
  readonly status = 502;
  readonly reason = 'upstream_body_too_large';
  constructor(readonly limit: number) {
    super(`Upstream response body exceeds ${limit} bytes`);
    this.name = 'UpstreamBodyTooLargeError';
  }
}

export type MultiHeaders = Record<string, string[]>;

export type ForwardInput = {
  /** Base URL, may include a path prefix (https://api.example.com/v1). */
  targetBaseUrl: string;
  /** Path + query of the incoming request. */
  path: string;
  method: string;
  headers?: Record<string, string | string[] | undefined>;
  /** Raw request bytes (RF-5); omitted for GET/HEAD. */
  body?: Buffer;
  policy: EgressPolicy;
  timeoutMs?: number;
  lookup?: LookupFn;
  /** Extra request headers to drop (e.g. x-mockora-env-token). */
  dropRequestHeaders?: string[];
  /** When true, a text/event-stream response is returned as a stream (RF-8). */
  streamEventStream?: boolean;
  /** D-11: abort once the (encoded) upstream body exceeds this many bytes. */
  maxBodyBytes?: number;  /** N-1: per-address TCP connect budget before the next address is tried. */
  addressAttemptTimeoutMs?: number;
};

export type ForwardResult = {
  url: string;
  status: number;
  /** Lower-cased, multi-valued (RF-3), hop-by-hop stripped. */
  headers: MultiHeaders;
  body: Buffer;
  /** Set instead of `body` for SSE pass-through. */
  stream?: IncomingMessage;
};

function connectionTokens(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(',') : value ?? '';
  return raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

export function joinUrl(base: string, path: string) {
  // a full target URL (callbacks) is used as is: no trailing slash appended
  if (!path) return base;
  const b = base.replace(/\/+$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

/** Copy request headers minus hop-by-hop + Connection-listed + caller drops. */
export function forwardableRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
  drop: string[] = []
): Record<string, string | string[]> {
  const dropSet = new Set([
    ...HOP_BY_HOP_HEADERS,
    ...connectionTokens(headers.connection),
    ...drop.map((d) => d.toLowerCase())
  ]);
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (v == null || dropSet.has(key)) continue;
    out[key] = v;
  }
  return out;
}

export function multiHeadersFromRaw(rawHeaders: string[]): MultiHeaders {
  const out: MultiHeaders = {};
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = rawHeaders[i]!.toLowerCase();
    (out[key] ??= []).push(rawHeaders[i + 1]!);
  }
  return out;
}

export function stripHopByHop(headers: MultiHeaders): MultiHeaders {
  const drop = new Set([
    ...HOP_BY_HOP_HEADERS,
    ...connectionTokens(headers.connection)
  ]);
  const out: MultiHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!drop.has(k.toLowerCase())) out[k.toLowerCase()] = [...v];
  }
  return out;
}

export function firstHeader(headers: MultiHeaders, name: string) {
  return headers[name.toLowerCase()]?.[0];
}

/** N-1: connect errors that mean "this address is not listening / reachable". */
const NEXT_ADDRESS_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'EAFNOSUPPORT',
  'ECONNRESET',
  'ETIMEDOUT'
]);
/** N-1: how long one address may take to accept TCP before the next is tried. */
export const ADDRESS_ATTEMPT_TIMEOUT_MS = 1_000;

/**
 * Forward one request to an upstream with the egress policy applied:
 * resolve DNS once, connect only to the validated (pinned) addresses, never
 * follow redirects (RF-4), read the body as raw bytes (RF-1), time out with
 * 504 (RF-7).
 *
 * N-1: like fetch / happy eyeballs, each resolved address is tried in turn
 * until one accepts the TCP connection, so `localhost` (::1 first, then
 * 127.0.0.1) reaches an IPv4-only or an IPv6-only dev server. Only connect
 * failures move on; once connected, the request is never re-sent.
 */
export async function forwardRequest(input: ForwardInput): Promise<ForwardResult> {
  const fullUrl = joinUrl(input.targetBaseUrl, input.path);
  const target = await resolveEgressTarget(fullUrl, input.policy, input.lookup);
  const { url } = target;
  const addresses = target.addresses?.length
    ? target.addresses
    : [{ address: target.address, family: target.family }];
  const isHttps = url.protocol === 'https:';
  const mod = isHttps ? https : http;
  const timeoutMs = input.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const attemptTimeoutMs = input.addressAttemptTimeoutMs ?? ADDRESS_ATTEMPT_TIMEOUT_MS;
  const method = input.method.toUpperCase();

  const headers: Record<string, string | string[]> = forwardableRequestHeaders(
    input.headers ?? {},
    input.dropRequestHeaders
  );
  headers.host = url.host;
  const body =
    method === 'GET' || method === 'HEAD' ? undefined : input.body ?? undefined;
  if (body && body.length) headers['content-length'] = String(body.length);

  return new Promise<ForwardResult>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      const err = new UpstreamTimeoutError(timeoutMs);
      req?.destroy(err);
      fail(err);
    }, timeoutMs);

    const attempt = (index: number) => {
      if (settled) return;
      const { address, family } = addresses[index]!;
      const hasNext = index + 1 < addresses.length;
      let connected = false;
      let movedOn = false;
      let attemptTimer: NodeJS.Timeout | undefined;
      const next = (current: http.ClientRequest) => {
        if (movedOn || settled) return;
        movedOn = true;
        if (attemptTimer) clearTimeout(attemptTimer);
        current.removeAllListeners('response');
        current.on('error', () => undefined);
        current.destroy();
        attempt(index + 1);
      };
      const current = mod.request({
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
        servername: isHttps && !isIP(url.hostname) ? url.hostname : undefined,
        // Pinned DNS: connect to exactly this validated address
        lookup: ((
          _host: string,
          opts: { all?: boolean } | undefined,
          cb: (...args: unknown[]) => void
        ) => {
          if (opts && opts.all) cb(null, [{ address, family }]);
          else cb(null, address, family);
        }) as unknown as http.RequestOptions['lookup']
      });
      req = current;
      current.on('socket', (socket) => {
        const onConnect = () => {
          connected = true;
          if (attemptTimer) clearTimeout(attemptTimer);
        };
        socket.once('connect', onConnect);
        socket.once('secureConnect', onConnect);
      });
      if (hasNext) {
        attemptTimer = setTimeout(() => {
          if (!connected) next(current);
        }, attemptTimeoutMs);
      }
      current.on('error', (err) => {
        if (movedOn) return;
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (!connected && hasNext && NEXT_ADDRESS_CODES.has(code)) {
          next(current);
          return;
        }
        if (attemptTimer) clearTimeout(attemptTimer);
        fail(err);
      });
      current.on('response', (res) => {
        if (attemptTimer) clearTimeout(attemptTimer);
        const resHeaders = stripHopByHop(multiHeadersFromRaw(res.rawHeaders));
        const ctype = (firstHeader(resHeaders, 'content-type') ?? '').toLowerCase();
        if (input.streamEventStream && ctype.startsWith('text/event-stream')) {
          settled = true;
          clearTimeout(timer);
          resolve({
            url: url.toString(),
            status: res.statusCode ?? 502,
            headers: resHeaders,
            body: Buffer.alloc(0),
            stream: res
          });
          return;
        }
        const limit = input.maxBodyBytes;
        const tooLarge = () => {
          const err = new UpstreamBodyTooLargeError(limit!);
          res.destroy();
          current.destroy();
          fail(err);
        };
        const declared = Number(res.headers['content-length']);
        if (limit !== undefined && Number.isFinite(declared) && declared > limit) {
          tooLarge();
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        res.on('data', (c: Buffer) => {
          if (settled) return;
          received += c.length;
          if (limit !== undefined && received > limit) {
            chunks.length = 0;
            tooLarge();
            return;
          }
          chunks.push(c);
        });
        res.on('error', (err) => fail(err));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            url: url.toString(),
            status: res.statusCode ?? 502,
            headers: resHeaders,
            body: Buffer.concat(chunks)
          });
        });
      });
      if (body && body.length) current.write(body);
      current.end();
    };
    attempt(0);
  });
}

const MAX_DECODED_BYTES = 64 * 1024 * 1024;

/**
 * A8: decode a content-encoded body to identity. Returns `rawEncoded: true`
 * (and the original bytes) when an encoding is unknown or decoding fails.
 */
export function decodeContentEncoding(
  body: Buffer,
  contentEncoding: string | undefined,
  /** D-11: decoded output cap (a larger result keeps the raw bytes). */
  maxOutputBytes: number = MAX_DECODED_BYTES
): { body: Buffer; rawEncoded: boolean; decoded: boolean } {
  const encodings = (contentEncoding ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && e !== 'identity');
  if (!encodings.length || !body.length) {
    return { body, rawEncoded: false, decoded: false };
  }
  let out = body;
  try {
    // Encodings are listed in the order applied; undo them in reverse.
    for (const enc of [...encodings].reverse()) {
      const opts = { maxOutputLength: Math.min(maxOutputBytes, MAX_DECODED_BYTES) };
      if (enc === 'gzip' || enc === 'x-gzip') out = zlib.gunzipSync(out, opts);
      else if (enc === 'br') out = zlib.brotliDecompressSync(out, opts);
      else if (enc === 'deflate') {
        try {
          out = zlib.inflateSync(out, opts);
        } catch {
          out = zlib.inflateRawSync(out, opts);
        }
      } else {
        return { body, rawEncoded: true, decoded: false };
      }
    }
  } catch {
    return { body, rawEncoded: true, decoded: false };
  }
  return { body: out, rawEncoded: false, decoded: true };
}
