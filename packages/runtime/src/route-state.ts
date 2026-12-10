import type { Request } from 'express';
import {
  RUNTIME_STATE_MAX_BYTES,
  SCENARIO_STARTED,
  type RouteDefinition,
  type RouteResponse,
  type RuntimeStateSnapshot
} from '@mockora/shared';
import { matchByRules, selectResponse } from './rules.js';

/** Picked response, or the SQ-2 `404 sequence_exhausted` outcome. */
export type RoutePick =
  | { kind: 'response'; response: RouteResponse; position?: number }
  | { kind: 'exhausted' }
  | { kind: 'none' };

/** mulberry32: small, fast, and reproducible for a given seed (Q10). */
export function nextRandom(state: number): { value: number; state: number } {
  let t = (state + 0x6d2b79f5) >>> 0;
  let r = Math.imul(t ^ (t >>> 15), t | 1);
  r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
  return { value: ((r ^ (r >>> 14)) >>> 0) / 4294967296, state: t };
}

export function seedOf(seed: string | undefined): number {
  if (seed === undefined || seed === '') return (Math.random() * 2 ** 32) >>> 0;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export type PickPlan =
  | { kind: 'none' }
  | { kind: 'ruled'; response: RouteResponse }
  | {
      kind: 'sequence';
      list: RouteResponse[];
      sequenceEnd: 'loop' | 'stick-on-last' | '404';
    }
  | { kind: 'random'; list: RouteResponse[]; seed?: string };

/**
 * Local match planning: scenario filter + rules. Sequence / random advance is
 * left to the authority (memory or Redis) so multipod stays globally ordered.
 */
export function planPick(
  req: Request,
  route: RouteDefinition,
  scenarioState: (name: string) => string
): PickPlan {
  const eligible = route.responses.filter(
    (r) =>
      r.enabled &&
      (!r.scenario?.requiredState || scenarioState(r.scenario.name) === r.scenario.requiredState)
  );
  if (!eligible.length) return { kind: 'none' };
  const ruled = matchByRules(req, eligible);
  if (ruled) return { kind: 'ruled', response: ruled };
  const mode = route.responseMode ?? 'rules';
  if (mode === 'rules') {
    const picked = selectResponse(req, eligible);
    return picked ? { kind: 'ruled', response: picked } : { kind: 'none' };
  }
  const list = eligible.filter((r) => r.rules.length === 0);
  if (!list.length) return { kind: 'none' };
  if (mode === 'random') return { kind: 'random', list, seed: route.randomSeed };
  return { kind: 'sequence', list, sequenceEnd: route.sequenceEnd ?? 'loop' };
}

export function resolveSequenceIndex(
  position: number,
  listLength: number,
  sequenceEnd: 'loop' | 'stick-on-last' | '404'
): { kind: 'index'; index: number } | { kind: 'exhausted' } {
  if (position < listLength) return { kind: 'index', index: position };
  if (sequenceEnd === '404') return { kind: 'exhausted' };
  if (sequenceEnd === 'stick-on-last') return { kind: 'index', index: listLength - 1 };
  return { kind: 'index', index: position % listLength };
}

/**
 * SQ-4..SQ-7: scenario states and sequence counters. They live in memory on
 * the A2 owner under its epoch; Node runs one request at a time, so taking
 * the next response is atomic without locks (Q7). Kept across a route save
 * (A5 hot-swap); reset by SS-2 events, SQ-5 resets and an owner change.
 */
export class RouteStateStore {
  private scenarios = new Map<string, string>();
  private sequences = new Map<string, number>();
  private rng = new Map<string, number>();
  /** Bumped on every change; the backup flushes only when it moved (RB-3). */
  version = 0;

  scenarioState(name: string) {
    return this.scenarios.get(name) ?? SCENARIO_STARTED;
  }

  /**
   * SQ-3 order: the scenario-state filter, then rules, then the sequence (or
   * random / default). The sequence advances only when no rule matched (Q4).
   */
  pick(req: Request, route: RouteDefinition): RoutePick {
    const plan = planPick(req, route, (n) => this.scenarioState(n));
    if (plan.kind === 'none') return { kind: 'none' };
    if (plan.kind === 'ruled') return this.taken(plan.response);
    if (plan.kind === 'random') {
      const state = this.rng.get(route.id) ?? seedOf(plan.seed);
      const next = nextRandom(state);
      this.rng.set(route.id, next.state);
      this.version += 1;
      return this.taken(plan.list[Math.floor(next.value * plan.list.length)]!);
    }
    const position = this.sequences.get(route.id) ?? 0;
    const resolved = resolveSequenceIndex(position, plan.list.length, plan.sequenceEnd);
    if (resolved.kind === 'exhausted') return { kind: 'exhausted' };
    this.sequences.set(route.id, position + 1);
    this.version += 1;
    return this.taken(plan.list[resolved.index]!, position);
  }

  private taken(response: RouteResponse, position?: number): RoutePick {
    const s = response.scenario;
    if (s?.newState && this.scenarioState(s.name) !== s.newState) {
      this.scenarios.set(s.name, s.newState);
      this.version += 1;
    }
    return { kind: 'response', response, ...(position !== undefined ? { position } : {}) };
  }

  /** SQ-5: all, or one scenario by name (its sequences stay). */
  reset(name?: string) {
    if (name) this.scenarios.delete(name);
    else {
      this.scenarios.clear();
      this.sequences.clear();
      this.rng.clear();
    }
    this.version += 1;
  }

  /** SQ-6: what Studio shows on each route. */
  view(routes: RouteDefinition[]) {
    return {
      scenarios: Object.fromEntries(this.scenarios),
      routes: routes
        .filter((r) => (r.responseMode ?? 'rules') !== 'rules' || r.responses.some((x) => x.scenario))
        .map((r) => ({
          routeId: r.id,
          responseMode: r.responseMode ?? 'rules',
          position: this.sequences.get(r.id) ?? 0,
          scenarios: [...new Set(r.responses.map((x) => x.scenario?.name).filter(Boolean) as string[])].map(
            (name) => ({ name, state: this.scenarioState(name) })
          )
        }))
    };
  }

  snapshot(): RuntimeStateSnapshot {
    return {
      scenarios: Object.fromEntries(this.scenarios),
      sequences: Object.fromEntries(this.sequences),
      rng: Object.fromEntries(this.rng)
    };
  }

  /** RB-4: state over 1 MB is not backed up (null); RB-6 restore input. */
  serialize(): string | null {
    const text = JSON.stringify(this.snapshot());
    return Buffer.byteLength(text) > RUNTIME_STATE_MAX_BYTES ? null : text;
  }

  restore(snapshot: RuntimeStateSnapshot) {
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    for (const [k, v] of Object.entries(snapshot.scenarios ?? {})) {
      if (typeof v === 'string') this.scenarios.set(k, v);
    }
    for (const [k, v] of Object.entries(snapshot.sequences ?? {})) {
      const n = num(v);
      if (n !== null && n >= 0) this.sequences.set(k, Math.floor(n));
    }
    for (const [k, v] of Object.entries(snapshot.rng ?? {})) {
      const n = num(v);
      if (n !== null) this.rng.set(k, n >>> 0);
    }
    this.version += 1;
  }
}
