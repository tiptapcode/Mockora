import type { Express, NextFunction, Request, Response } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { log } from './ops/logger.js';
import { settingBool, settingInt, settingList } from './config.js';
import { HttpError, mapDatabaseError } from './http-errors.js';

/**
 * Express production middleware stack (performance + baseline security).
 * See docs/best-practices.md and Express official guides.
 */
export function applyHttpMiddleware(app: Express) {
  app.disable('x-powered-by');

  // Behind Compose/Helm/Ingress reverse proxies
  if (settingBool('TRUST_PROXY')) {
    app.set('trust proxy', 1);
  }

  app.use(
    helmet({
      // JSON API — CSP is less useful here; keep other helmet defaults
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' }
    })
  );

  const origins = settingList('CORS_ORIGINS')
    .filter(Boolean);
  app.use(
    cors({
      origin: origins.length ? origins : true,
      maxAge: 600
    })
  );

  // Gzip/brotli JSON responses — big win for environment exports / list payloads
  app.use(
    compression({
      threshold: 1024,
      filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        return compression.filter(req, res);
      }
    })
  );
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * R3-3: never returns an internal error message, in any mode. Every error is
 * logged server-side with a request id; a 5xx (anything without a deliberate
 * 4xx status) gets a generic body carrying that id.
 */
export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
) {
  // DE-1: deliberate errors and database data-entry errors answer with a
  // reason (and the field), never a 500
  const known = err instanceof HttpError ? err : mapDatabaseError(err);
  if (known) {
    log.warn('http.client_error', {
      method: req.method,
      path: req.path,
      status: known.status,
      reason: known.reason,
      ...(err instanceof HttpError ? {} : { error: err instanceof Error ? err.message : String(err) })
    });
    if (res.headersSent) return;
    if (known.status === 503) res.setHeader('Retry-After', '1');
    res.status(known.status).json(known.body());
    return;
  }
  const e = (err && typeof err === 'object' ? err : {}) as { status?: unknown; statusCode?: unknown };
  const raw = Number(e.status ?? e.statusCode);
  const status = Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500;
  const requestId = randomUUID();
  (status >= 500 ? log.error : log.warn)('http.error', {
    requestId,
    method: req.method,
    path: req.path,
    status,
    error: err instanceof Error ? err.message : String(err),
    ...(status >= 500 && err instanceof Error && err.stack ? { stack: err.stack } : {})
  });
  if (res.headersSent) return;
  res.setHeader('X-Request-Id', requestId);
  if (status < 500) {
    // deliberate client errors (a 4xx status set by our code, body-parser or
    // http-errors) carry a message written for the caller
    res.status(status).json({ error: err instanceof Error ? err.message : 'Bad request', requestId });
    return;
  }
  res.status(status).json({ error: 'Internal Server Error', reason: 'internal_error', requestId });
}

export function configureServerTimeouts(server: {
  headersTimeout?: number;
  requestTimeout?: number;
  keepAliveTimeout?: number;
  timeout?: number;
}) {
  // Node http.Server timeouts — drop slowloris / hung clients
  server.headersTimeout = settingInt('HTTP_HEADERS_TIMEOUT_MS') ?? 65_000;
  server.requestTimeout = settingInt('HTTP_REQUEST_TIMEOUT_MS') ?? 60_000;
  server.keepAliveTimeout = settingInt('HTTP_KEEPALIVE_TIMEOUT_MS') ?? 72_000;
  server.timeout = settingInt('HTTP_SOCKET_TIMEOUT_MS') ?? 120_000;
}
