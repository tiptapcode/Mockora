import type { EnvironmentDefinition, RouteDefinition, RouteResponse } from '@mockora/shared';

/** OI-1: what an OpenAPI import added, worked out from the before/after env. */
export interface ImportSummary {
  routes: number;
  responses: number;
  /** "METHOD /path status" for responses the importer gave a placeholder body. */
  placeholders: string[];
  /** U1: "METHOD /path" already in the environment and left alone. */
  skipped?: string[];
  /** U1: "METHOD /path" refreshed from the spec (Replace matching routes). */
  replaced?: string[];
}

/** U1: the server's import summary (routes = newly added). */
export function fromServerSummary(s: { routes: number; responses: number; placeholders: string[]; skipped?: string[]; replaced?: string[] }): ImportSummary {
  return { routes: s.routes, responses: s.responses, placeholders: s.placeholders, skipped: s.skipped ?? [], replaced: s.replaced ?? [] };
}

/** The importer labels responses with no example or schema like this. */
export const PLACEHOLDER_LABEL = /placeholder \(no schema in spec\)/;

/**
 * True while a response still holds the importer's placeholder: the labelled
 * `{"_mockora": "placeholder", ...}` body, or the older `{"message": "METHOD
 * /path"}` one under the placeholder label. Once the body is edited it stops
 * counting, so the flag in the route list goes away when the gap is filled in.
 */
export function isPlaceholderResponse(route: Pick<RouteDefinition, 'method' | 'path'>, res: Pick<RouteResponse, 'label' | 'body'>): boolean {
  let body: unknown;
  try {
    body = JSON.parse(res.body);
  } catch {
    return false;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const o = body as Record<string, unknown>;
  if (o._mockora === 'placeholder') return true;
  return PLACEHOLDER_LABEL.test(res.label) && Object.keys(o).length === 1 && o.message === `${route.method} ${route.path}`;
}

/** Responses of a route that are still placeholders. */
export function placeholderCount(route: RouteDefinition): number {
  return route.responses.filter((r) => isPlaceholderResponse(route, r)).length;
}

export function summarizeImport(before: EnvironmentDefinition, after: EnvironmentDefinition): ImportSummary {
  const known = new Set(before.routes.map((r) => r.id));
  const added = after.routes.filter((r) => !known.has(r.id));
  const placeholders: string[] = [];
  let responses = 0;
  for (const route of added) {
    for (const res of route.responses) {
      responses++;
      if (PLACEHOLDER_LABEL.test(res.label)) placeholders.push(`${route.method} ${route.path} ${res.statusCode}`);
    }
  }
  return { routes: added.length, responses, placeholders };
}

export function importSummaryText(s: ImportSummary): string {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const extra = [
    s.replaced?.length ? `${plural(s.replaced.length, 'matching route')} replaced` : '',
    s.skipped?.length ? `${plural(s.skipped.length, 'route')} already there, skipped` : ''
  ].filter(Boolean);
  const tail = extra.length ? ` ${extra.join('; ')}.` : '';
  if (s.skipped !== undefined || s.replaced !== undefined) {
    const head = `${plural(s.routes, 'new route')} imported`;
    return s.placeholders.length
      ? `${head}; ${s.placeholders.length} response${s.placeholders.length === 1 ? '' : 's'} without an example or schema got a placeholder body.${tail}`
      : `${head}.${tail}`;
  }
  const base = `${plural(s.routes, 'route')}, ${plural(s.responses, 'response')} imported`;
  return s.placeholders.length
    ? `${base}; ${s.placeholders.length} without an example or schema got a placeholder body.`
    : `${base}, all with bodies from the spec.`;
}
