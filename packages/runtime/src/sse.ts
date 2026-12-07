import type { Response as ExpressResponse } from 'express';
import { SSE_LIMITS, type SseConfig, type SseEventDefinition } from '@mockora/shared';

export type SseLimits = {
  maxEventsPerStream: number;
  maxStreamMs: number;
  maxConcurrentStreams: number;
  keepAliveMs: number;
  maxBufferedBytes: number;
  /** SE-6: sandbox timeout per event for streaming scripts (idle time). */
  scriptIdleMs: number;
};

export const DEFAULT_SSE_LIMITS: SseLimits = { ...SSE_LIMITS, scriptIdleMs: 5_000 };

/** Where a (re)connecting client starts, per SE-5. */
export type SseStart =
  | { kind: 'fresh'; index: 0 }
  | { kind: 'resume'; index: number }
  | { kind: 'reset'; index: 0; reason: 'epoch_changed' | 'unknown_id' | 'malformed_id' };

const SYNTH = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(.*)$/i;

/** SE-5: the id written on the wire for event `index`. */
export function sseEventId(event: SseEventDefinition | undefined, epoch: string, index: number) {
  return event?.id ? event.id : `${epoch}.${index}`;
}

/**
 * SE-5 (rev 9): a configured id is looked up in the current event list
 * (first match resumes at index + 1). Otherwise a synthesized
 * `<epoch>.<index>` id with the current epoch resumes at index + 1. A
 * different epoch (E11), an unknown id (E12) or a malformed synthesized id
 * (E15) restarts from event 0 behind a `mockora-reset` event.
 */
export function resolveSseStart(
  lastEventId: string | undefined,
  events: SseEventDefinition[],
  epoch: string
): SseStart {
  if (lastEventId === undefined || lastEventId === '') return { kind: 'fresh', index: 0 };
  const configured = events.findIndex((e) => e.id === lastEventId);
  if (configured >= 0) return { kind: 'resume', index: configured + 1 };
  const m = SYNTH.exec(lastEventId);
  if (!m) return { kind: 'reset', index: 0, reason: 'unknown_id' };
  const [, idEpoch, rawIndex] = m;
  if (!/^(0|[1-9]\d{0,8})$/.test(rawIndex!)) return { kind: 'reset', index: 0, reason: 'malformed_id' };
  if (idEpoch!.toLowerCase() !== epoch.toLowerCase()) return { kind: 'reset', index: 0, reason: 'epoch_changed' };
  const index = Number(rawIndex);
  // a synthesized id must name an event that really carries a synthesized id
  if (index >= events.length || events[index]!.id) return { kind: 'reset', index: 0, reason: 'unknown_id' };
  return { kind: 'resume', index: index + 1 };
}

/** One SSE frame. Multi-line data becomes several `data:` lines. */
export function formatSseFrame(frame: { id?: string; event?: string; retry?: number; data: string }) {
  let out = '';
  if (frame.id !== undefined) out += `id: ${frame.id.replace(/[\r\n]/g, '')}\n`;
  if (frame.event) out += `event: ${frame.event.replace(/[\r\n]/g, '')}\n`;
  if (frame.retry !== undefined && Number.isFinite(frame.retry)) out += `retry: ${Math.max(0, Math.floor(frame.retry))}\n`;
  for (const line of String(frame.data).split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  return `${out}\n`;
}

export type SseEndReason =
  | 'completed'
  | 'client_closed'
  | 'dropped'
  | 'max_events'
  | 'max_duration'
  | 'backpressure'
  | 'script_timeout'
  | 'script_error'
  | 'server_stopping';

/**
 * A live SSE stream: headers, keep-alive comments (SE-1), the duration cap
 * (SE-7) and the 1 MB backpressure guard (SE-6). Writers call `send()`; the
 * owner decides when to `end()` or `drop()`.
 */
export class SseStream {
  events = 0;
  closed = false;
  endReason: SseEndReason | null = null;
  private keepAlive: NodeJS.Timeout | null = null;
  private maxTimer: NodeJS.Timeout | null = null;
  private onEndCbs: Array<(reason: SseEndReason) => void> = [];

  constructor(
    private res: ExpressResponse,
    private limits: SseLimits
  ) {}

  open(extraHeaders: Record<string, string>) {
    const res = this.res;
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // SE-8: tell any reverse proxy in front not to buffer
    res.setHeader('X-Accel-Buffering', 'no');
    res.removeHeader('Content-Length');
    res.socket?.setNoDelay(true);
    res.socket?.setTimeout(0);
    res.flushHeaders();
    res.on('close', () => this.finish(this.endReason ?? 'client_closed'));
    this.keepAlive = setInterval(() => this.write(': keep-alive\n\n'), this.limits.keepAliveMs);
    this.keepAlive.unref?.();
    this.maxTimer = setTimeout(() => this.end('max_duration'), this.limits.maxStreamMs);
    this.maxTimer.unref?.();
  }

  onEnd(cb: (reason: SseEndReason) => void) {
    this.onEndCbs.push(cb);
  }

  private write(chunk: string) {
    if (this.closed) return false;
    this.res.write(chunk);
    // SE-6: a client that does not read must not grow our memory
    if (this.res.writableLength > this.limits.maxBufferedBytes) {
      this.drop('backpressure');
      return false;
    }
    return true;
  }

  /** Returns false when the stream is (now) closed. */
  send(frame: { id?: string; event?: string; retry?: number; data: string }) {
    if (this.closed) return false;
    if (this.events >= this.limits.maxEventsPerStream) {
      this.end('max_events');
      return false;
    }
    if (!this.write(formatSseFrame(frame))) return false;
    this.events += 1;
    return true;
  }

  /** A comment-free control event (mockora-reset) that does not count as an event. */
  control(event: string, data: unknown) {
    this.write(formatSseFrame({ event, data: JSON.stringify(data) }));
  }

  end(reason: SseEndReason) {
    if (this.closed) return;
    this.endReason = reason;
    this.res.end();
    this.finish(reason);
  }

  /** SE-4: cut the connection without a final event or a clean end. */
  drop(reason: SseEndReason) {
    if (this.closed) return;
    this.endReason = reason;
    const socket = this.res.socket;
    if (reason === 'dropped' && socket && !socket.destroyed) {
      // deliver what was sent, then cut: FIN without the terminating chunk,
      // so the client sees an incomplete response and no final event
      socket.end();
      setTimeout(() => socket.destroy(), 1_000).unref?.();
    } else {
      socket?.destroy();
      this.res.destroy();
    }
    this.finish(reason);
  }

  private finish(reason: SseEndReason) {
    if (this.keepAlive) clearInterval(this.keepAlive);
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.keepAlive = null;
    this.maxTimer = null;
    if (this.closed) return;
    this.closed = true;
    this.endReason = reason;
    for (const cb of this.onEndCbs.splice(0)) cb(reason);
  }
}

export function delayFor(event: SseEventDefinition, config: SseConfig) {
  const base = Math.max(0, event.delayMs ?? 0);
  const jitter = config.jitterMs ? Math.random() * config.jitterMs : 0;
  return base + jitter;
}
