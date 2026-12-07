'use client';

import type { AuthRole } from '@mockora/shared';
import type { ScenarioView } from '../lib/api';

/**
 * SQ-6: only roles the API lets reset scenarios (editor and up) see Reset.
 * An allow-list, so a missing, failed or unknown role never shows it. With
 * auth off, the API reports effectiveRole 'admin'.
 */
export function canResetScenarios(role: AuthRole | null | undefined): boolean {
  return role === 'editor' || role === 'admin';
}

export type ScenarioStatePanelProps = {
  /** null until the first GET /scenarios answered */
  view: ScenarioView | null;
  routeId: string;
  /** SQ-6 / UI-SEQ-1: a viewer sees the state but cannot reset it */
  canReset: boolean;
  onRefresh: () => void;
  /** no name: every scenario and sequence position; a name: that scenario only */
  onReset: (name?: string) => void;
};

/** One line describing the route's live sequence position and scenario states. */
export function scenarioStateText(view: ScenarioView | null, routeId: string): string {
  if (!view) return 'Not loaded';
  if (view.running === false) return 'Mock is not running';
  const live = view.routes.find((r) => r.routeId === routeId);
  if (!live) return 'No sequence or scenario';
  const head = live.responseMode === 'sequential' ? `Next position ${live.position}` : `Mode ${live.responseMode}`;
  return head + live.scenarios.map((sc) => ` · ${sc.name}: ${sc.state}`).join('');
}

/** SQ-6: the route's current position / scenario state, with Refresh and Reset. */
export function ScenarioStatePanel({ view, routeId, canReset, onRefresh, onReset }: ScenarioStatePanelProps) {
  const live = view?.running === false ? undefined : view?.routes.find((r) => r.routeId === routeId);
  return (
    <div className="field" data-testid="scenario-state">
      <label>Live state</label>
      <p className="muted field-hint">{scenarioStateText(view, routeId)}</p>
      <div className="row">
        <button type="button" className="btn" onClick={onRefresh}>
          Refresh
        </button>
        {canReset
          ? (live?.scenarios ?? []).map((sc) => (
              <button
                key={sc.name}
                type="button"
                className="btn"
                onClick={() => onReset(sc.name)}
                title={`Reset scenario “${sc.name}” to Started`}
              >
                Reset {sc.name}
              </button>
            ))
          : null}
        {canReset ? (
          <button
            type="button"
            className="btn"
            onClick={() => onReset()}
            title="Reset every scenario and sequence position (the request journal is kept)"
          >
            Reset scenarios
          </button>
        ) : null}
      </div>
    </div>
  );
}
