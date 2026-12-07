import type { Request } from 'express';
import type { ResponseRule, RouteResponse } from '@mockora/shared';

function getTargetValue(req: Request, rule: ResponseRule): unknown {
  switch (rule.target) {
    case 'method':
      return req.method;
    case 'path':
      return req.path;
    case 'query':
      return rule.modifier ? req.query[rule.modifier] : req.query;
    case 'header': {
      if (!rule.modifier) return undefined;
      return req.header(rule.modifier);
    }
    case 'cookie': {
      const cookie = req.headers.cookie ?? '';
      const part = cookie
        .split(';')
        .map((c) => c.trim())
        .find((c) => c.startsWith(`${rule.modifier}=`));
      return part?.slice(rule.modifier.length + 1);
    }
    case 'body': {
      const body = req.body;
      if (!rule.modifier) return body;
      if (body && typeof body === 'object') {
        return (body as Record<string, unknown>)[rule.modifier];
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function matchRule(req: Request, rule: ResponseRule): boolean {
  const actual = getTargetValue(req, rule);
  const expected = rule.value;
  let ok = false;

  switch (rule.operator) {
    case 'equals':
      ok = String(actual ?? '') === expected;
      break;
    case 'not_equals':
      ok = String(actual ?? '') !== expected;
      break;
    case 'contains':
      ok = String(actual ?? '').includes(expected);
      break;
    case 'regex':
      try {
        ok = new RegExp(expected).test(String(actual ?? ''));
      } catch {
        ok = false;
      }
      break;
    case 'null':
      ok = actual == null;
      break;
    case 'empty':
      ok =
        actual == null ||
        actual === '' ||
        (Array.isArray(actual) && actual.length === 0);
      break;
    default:
      ok = false;
  }

  return rule.invert ? !ok : ok;
}

/** The first enabled response whose rules match (rules-less responses never match here). */
export function matchByRules(req: Request, responses: RouteResponse[]): RouteResponse | null {
  for (const response of responses) {
    if (!response.enabled || !response.rules.length) continue;
    const results = response.rules.map((rule) => matchRule(req, rule));
    const matched =
      response.rulesOperator === 'AND'
        ? results.every(Boolean)
        : results.some(Boolean);
    if (matched) return response;
  }
  return null;
}

/**
 * `rules` mode without route state: rules first, then the default.
 * SQ-1 / Q8: the fallback is deterministic (first default, then the first
 * response without rules, then the first enabled); random is opt-in only.
 */
export function selectResponse(
  req: Request,
  responses: RouteResponse[]
): RouteResponse | null {
  const enabled = responses.filter((r) => r.enabled);
  if (!enabled.length) return null;
  const ruled = matchByRules(req, enabled);
  if (ruled) return ruled;
  return (
    enabled.find((r) => r.isDefault) ??
    enabled.find((r) => r.rules.length === 0) ??
    enabled[0]!
  );
}
