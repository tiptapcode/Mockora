import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { setupDom } from '../test/dom';

/** Issue 1: Retry-After is honoured exactly and shows once, as a bottom countdown. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let api: typeof import('../lib/api');
let rl: typeof import('../lib/rate-limit');
let toastMod: typeof import('./feedback/Toast');
const realFetch = globalThis.fetch;
let sent: Array<{ url: string; headers: Record<string, string> }> = [];

function stub(status: number, body: unknown, headers: Record<string, string> = {}) {
  sent = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    sent.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  }) as typeof fetch;
}

describe('rate limit notice (issue 1)', () => {
  before(async () => {
    h = await setupDom();
    api = await import('../lib/api');
    rl = await import('../lib/rate-limit');
    toastMod = await import('./feedback/Toast');
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    h.act(() => rl.resetRateLimit());
  });
  after(() => h.close());

  it('parses Retry-After as seconds or an HTTP date, and falls back to the body', () => {
    const now = Date.parse('2026-12-06T00:00:00Z');
    assert.equal(rl.parseRetryAfter('7', null, now), 7);
    assert.equal(rl.parseRetryAfter(new Date(now + 4200).toUTCString(), null, now), 4);
    assert.equal(rl.parseRetryAfter(null, 3, now), 3);
    assert.equal(rl.parseRetryAfter(null, null, now), 1);
  });

  it('marks Studio calls, and after a 429 waits exactly Retry-After before sending again', async () => {
    stub(200, { environment: { id: 'e1', version: 1 }, status: {} });
    await api.getEnvironment('e1');
    assert.equal(sent[0]!.headers['X-Mockora-Client'], 'studio');

    stub(429, { error: 'Too many requests. Try again in 7s.', reason: 'rate_limited', retryAfter: 7 }, { 'retry-after': '7' });
    await assert.rejects(api.getEnvironment('e1'), (err: InstanceType<typeof api.ApiError>) => {
      assert.equal(err.status, 429);
      assert.equal(err.reason, 'rate_limited');
      assert.equal(err.message, 'Too many requests. Try again in 7s.');
      return true;
    });
    assert.equal(rl.rateLimitRemaining(), 7);
    // while waiting, nothing is sent
    stub(200, { environment: { id: 'e1', version: 1 }, status: {} });
    await assert.rejects(api.getEnvironment('e1'), /Too many requests/);
    assert.equal(sent.length, 0);
    assert.equal(rl.rateLimitRemaining(Date.now() + 7000), 0);
  });

  it('shows one countdown at the bottom and drops error toasts that repeat it', async () => {
    let push: ((t: { title: string; tone?: 'error' }) => void) | null = null;
    function ToastProbe() {
      push = toastMod.useToast().push;
      return null;
    }
    const view = h.mount(
      <toastMod.ToastProvider>
        <ToastProbe />
      </toastMod.ToastProvider>
    );
    assert.equal(view.container.querySelector('[data-testid="rate-limit-notice"]'), null);
    h.act(() => rl.reportRateLimit(5));
    const notice = view.container.querySelector('[data-testid="rate-limit-notice"]');
    assert.ok(notice);
    assert.ok(notice.closest('.toast-viewport'), 'lives in the bottom toast area');
    assert.match(notice.textContent ?? '', /Try again in 5s/);
    h.act(() => push!({ title: 'Too many requests. Try again in 5s.', tone: 'error' }));
    assert.equal(view.container.querySelectorAll('.toast').length, 1, 'no second rate-limit message');
    h.act(() => rl.resetRateLimit());
    assert.equal(view.container.querySelector('[data-testid="rate-limit-notice"]'), null);
    view.unmount();
  });
});
