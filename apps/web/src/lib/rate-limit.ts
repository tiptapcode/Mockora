/**
 * Issue 1: one place that knows the API said "wait". The server's
 * Retry-After is honoured exactly: until it passes, calls are not sent, and
 * the single notice at the bottom of the screen counts down to it.
 */

type Listener = (untilMs: number) => void;

let untilMs = 0;
const listeners = new Set<Listener>();

export const RATE_LIMITED_PREFIX = 'Too many requests';

/** Seconds from a Retry-After header (seconds or an HTTP date) or the body's retryAfter. */
export function parseRetryAfter(header: string | null, bodyValue: unknown, now = Date.now()): number {
  if (header) {
    const n = Number(header);
    if (Number.isFinite(n) && n >= 0) return Math.max(1, Math.ceil(n));
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(1, Math.ceil((at - now) / 1000));
  }
  if (typeof bodyValue === 'number' && Number.isFinite(bodyValue) && bodyValue > 0) return Math.ceil(bodyValue);
  return 1;
}

export function reportRateLimit(seconds: number, now = Date.now()) {
  const next = now + Math.max(1, seconds) * 1000;
  if (next <= untilMs) return;
  untilMs = next;
  for (const l of listeners) l(untilMs);
}

/** Whole seconds left, 0 when calls may go out. */
export function rateLimitRemaining(now = Date.now()): number {
  return untilMs > now ? Math.ceil((untilMs - now) / 1000) : 0;
}

export function rateLimitedMessage(seconds: number) {
  return `${RATE_LIMITED_PREFIX}. Try again in ${seconds}s.`;
}

export function isRateLimitedMessage(message: string | null | undefined) {
  return typeof message === 'string' && message.startsWith(RATE_LIMITED_PREFIX);
}

export function subscribeRateLimit(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tests only. */
export function resetRateLimit() {
  untilMs = 0;
  for (const l of listeners) l(0);
}
