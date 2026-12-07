import type { Response } from 'express';
import type { StudioEvent } from '@mockora/shared';

/**
 * In-process SSE fan-out for studio realtime updates.
 * Multi-pod: Redis cache events already trigger reloader; each pod fans out locally.
 */
export class StudioEventBus {
  private clients = new Map<Response, (event: StudioEvent) => StudioEvent | null>();

  /** `filter` may drop or narrow an event for this subscriber (API-1 scope). */
  subscribe(res: Response, filter?: (event: StudioEvent) => StudioEvent | null) {
    this.clients.set(res, filter ?? ((e) => e));
    res.on('close', () => this.clients.delete(res));
  }

  publish(event: StudioEvent) {
    for (const [res, filter] of this.clients) {
      const visible = filter(event);
      if (!visible) continue;
      const payload = `event: ${visible.type}\ndata: ${JSON.stringify(visible)}\n\n`;
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  get size() {
    return this.clients.size;
  }
}

export const studioBus = new StudioEventBus();
