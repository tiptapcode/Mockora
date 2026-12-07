import express from 'express';
import { toRouterPath } from '@mockora/shared';

/**
 * RP-1: null when the router accepts the route path, else the message.
 * Parses with the shared syntax, then registers on a throwaway router so the
 * check is the router's own.
 */
export function checkRoutePath(path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim()) return 'Path is required';
  try {
    const compiled = toRouterPath(path);
    express.Router().all(compiled, () => undefined);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** RP-1: the first enabled-or-not route whose path the router cannot take. */
export function findRoutePathProblem(routes: unknown): { index: number; routeId: string | null; method: string; path: string; message: string } | null {
  if (!Array.isArray(routes)) return null;
  for (let index = 0; index < routes.length; index++) {
    const r = routes[index] as { id?: unknown; method?: unknown; path?: unknown; type?: unknown } | null;
    if (!r || typeof r !== 'object') continue;
    const message = checkRoutePath(r.path);
    if (message) {
      return {
        index,
        routeId: typeof r.id === 'string' ? r.id : null,
        method: typeof r.method === 'string' ? r.method : '',
        path: typeof r.path === 'string' ? r.path : '',
        message
      };
    }
  }
  return null;
}
