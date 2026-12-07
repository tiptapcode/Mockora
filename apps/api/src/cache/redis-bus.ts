import { Redis } from 'ioredis';
import type { CacheSyncEvent } from '@mockora/shared';
import { log } from '../ops/logger.js';

const CHANNEL = process.env.MOCKORA_REDIS_CHANNEL || 'mockora:cache';

export type CacheEventHandler = (event: CacheSyncEvent) => void | Promise<void>;

export class RedisCacheBus {
  private publisher: Redis | null = null;
  private subscriber: Redis | null = null;
  private handler: CacheEventHandler | null = null;

  static enabled() {
    const mode = (process.env.MOCKORA_MODE || '').toLowerCase();
    if (mode === 'desktop' || mode === 'local') return false;
    return Boolean(process.env.REDIS_URL);
  }

  async start(handler: CacheEventHandler) {
    if (!RedisCacheBus.enabled()) return;
    this.handler = handler;
    this.publisher = new Redis(process.env.REDIS_URL!);
    this.subscriber = new Redis(process.env.REDIS_URL!);
    for (const c of [this.publisher, this.subscriber]) {
      c.on('error', (err) => log.warn('redis_bus.error', { error: err.message }));
    }

    await this.subscriber.subscribe(CHANNEL);
    this.subscriber.on('message', (_channel: string, message: string) => {
      try {
        const event = JSON.parse(message) as CacheSyncEvent;
        void this.handler?.(event);
      } catch {
        // ignore malformed events
      }
    });
  }

  async publish(event: CacheSyncEvent) {
    if (!this.publisher) return;
    await this.publisher.publish(CHANNEL, JSON.stringify(event));
  }

  async stop() {
    await this.subscriber?.unsubscribe(CHANNEL);
    await this.subscriber?.quit();
    await this.publisher?.quit();
    this.subscriber = null;
    this.publisher = null;
  }
}
