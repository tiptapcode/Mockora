import type { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { AuthedRequest } from './auth/middleware.js';
import { settingInt } from './config.js';

/**
 * Issue 1: who the /api request limit is for. The Studio (a signed-in
 * session, or the local Studio when sign-in is off) has its own generous
 * bucket, so a person clicking around never shares a budget with scripts,
 * tokens or anonymous callers.
 */
export type CallerKind = 'studio' | 'token' | 'anonymous';

export const STUDIO_CLIENT_HEADER = 'x-mockora-client';

export function callerKind(req: AuthedRequest, authEnforced: boolean): CallerKind {
  if (req.session) return 'studio';
  if (req.apiKey) return 'token';
  // with sign-in off there is nothing to protect per person; the Studio
  // marks its own calls so they skip the automation budget
  if (!authEnforced && req.get(STUDIO_CLIENT_HEADER) === 'studio') return 'studio';
  return 'anonymous';
}

export type RateLimitSettings = {
  windowMs: number;
  /** anonymous and token callers, per IP or per token */
  max: number;
  /** Studio callers, per person or per IP; 0 turns the Studio limit off */
  studioMax: number;
};

export function rateLimitSettings(): RateLimitSettings {
  return {
    windowMs: settingInt('RATE_LIMIT_WINDOW_MS') ?? 10_000,
    max: settingInt('RATE_LIMIT_MAX') ?? 300,
    studioMax: settingInt('MOCKORA_STUDIO_RATE_LIMIT') ?? 2000
  };
}

/** Seconds until the window resets, never 0, and the same value header and body carry. */
export function retryAfterSeconds(resetTime: Date | undefined, windowMs: number, now = Date.now()): number {
  const ms = resetTime ? resetTime.getTime() - now : windowMs;
  return Math.max(1, Math.ceil(ms / 1000));
}

function tooMany(windowMs: number) {
  return (req: Request, res: Response) => {
    const info = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit;
    const wait = retryAfterSeconds(info?.resetTime, windowMs);
    res.setHeader('Retry-After', String(wait));
    res.status(429).json({ error: `Too many requests. Try again in ${wait}s.`, reason: 'rate_limited', retryAfter: wait });
  };
}

const skipped = (req: Request) => req.path.startsWith('/api/health') || req.path.startsWith('/m/');

/**
 * One middleware: Studio callers use the Studio bucket, everyone else the
 * automation bucket keyed by token id or IP. Runs after the caller is
 * identified (createAuthMiddleware) so a session is known.
 */
export function createApiRateLimiter(authEnforced: () => boolean, settings = rateLimitSettings()): RequestHandler {
  const ip = (req: Request) => ipKeyGenerator(req.ip ?? 'unknown');
  const automation = rateLimit({
    windowMs: settings.windowMs,
    limit: settings.max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => {
      const key = (req as AuthedRequest).apiKey;
      return key ? `token:${key.id}` : `ip:${ip(req)}`;
    },
    handler: tooMany(settings.windowMs)
  });
  const studio =
    settings.studioMax > 0
      ? rateLimit({
          windowMs: settings.windowMs,
          limit: settings.studioMax,
          standardHeaders: 'draft-7',
          legacyHeaders: false,
          keyGenerator: (req) => {
            const s = (req as AuthedRequest).session;
            return s ? `session:${s.sub}` : `studio:${ip(req)}`;
          },
          handler: tooMany(settings.windowMs)
        })
      : null;
  return (req: Request, res: Response, next: NextFunction) => {
    if (skipped(req)) return next();
    if (callerKind(req as AuthedRequest, authEnforced()) === 'studio') return studio ? studio(req, res, next) : next();
    return automation(req, res, next);
  };
}
