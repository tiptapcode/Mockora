'use client';

import { useEffect, useState } from 'react';
import { rateLimitRemaining, rateLimitedMessage, subscribeRateLimit } from '@/lib/rate-limit';

/**
 * Issue 1: the only place a rate limit shows (bottom of the screen, with
 * the toasts). Counts down to the server's Retry-After, then disappears.
 */
export function RateLimitNotice() {
  const [left, setLeft] = useState(() => rateLimitRemaining());

  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      const s = rateLimitRemaining();
      setLeft(s);
      if (s > 0) timer = window.setTimeout(tick, 250);
    };
    const unsubscribe = subscribeRateLimit(() => {
      if (timer) window.clearTimeout(timer);
      tick();
    });
    tick();
    return () => {
      unsubscribe();
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  if (left <= 0) return null;
  return (
    <div className="toast toast-error rate-limit-notice" role="status" aria-live="polite" data-testid="rate-limit-notice">
      <div className="toast-body">
        <div className="toast-title">{rateLimitedMessage(left)}</div>
        <div className="toast-desc">Requests pause until then. Nothing you typed is lost.</div>
      </div>
    </div>
  );
}
