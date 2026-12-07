'use client';

import {
  DEFAULT_REDACTED_QUERY_PARAMS,
  DEFAULT_REDACTED_REQUEST_HEADERS,
  type CassetteMatchMode,
  type EnvironmentDefinition,
  type TrafficMode
} from '@mockora/shared';
import { FieldLabel, InfoTip } from './ui/InfoTip';
import { Select } from './ui/Select';

/** UI-1: clearing a cassette always asks first. */
export const CLEAR_CASSETTE_CONFIRM = {
  title: 'Clear cassette?',
  description: 'Deletes all recorded interactions for this environment.',
  confirmLabel: 'Clear',
  danger: true
} as const;

const HEADER_LABELS: Record<string, string> = {
  authorization: 'Authorization',
  cookie: 'Cookie',
  'proxy-authorization': 'Proxy-Authorization',
  'x-api-key': 'X-Api-Key',
  'x-mockora-env-token': 'X-Mockora-Env-Token'
};

/**
 * UI-2: the secrets warning lists exactly what is redacted, built from the
 * same lists the recorder uses, so the text can't drift from the behaviour.
 */
export function redactionNotice(): string {
  const headers = [
    ...DEFAULT_REDACTED_REQUEST_HEADERS.map((h) => HEADER_LABELS[h] ?? h),
    'Set-Cookie'
  ];
  const params = DEFAULT_REDACTED_QUERY_PARAMS;
  return (
    `Recorded data can contain secrets. Mockora redacts ${headers.slice(0, -1).join(', ')} ` +
    `and ${headers[headers.length - 1]} headers and the ${params.slice(0, -1).join(', ')} ` +
    `and ${params[params.length - 1]} query parameters before storing.`
  );
}

/** studio-traffic-ui: the chip that shows which traffic mode is live. */
export function trafficChip(
  env: Partial<Pick<EnvironmentDefinition, 'trafficMode' | 'cassetteTargetBaseUrl'>>
) {
  const mode = env.trafficMode ?? 'mock';
  if (mode === 'record') {
    const target = (env.cassetteTargetBaseUrl ?? '').trim();
    return { mode, label: target ? `Recording → ${target}` : 'Recording (no target)' };
  }
  if (mode === 'replay') return { mode, label: 'Replaying cassette' };
  return { mode, label: 'Mock' };
}

export type TrafficPanelProps = {
  env: Pick<EnvironmentDefinition, 'id'> &
    Partial<
      Pick<
        EnvironmentDefinition,
        'trafficMode' | 'cassetteTargetBaseUrl' | 'cassetteMatchMode' | 'restoreRuntimeState'
      >
    >;
  cassetteCount: number;
  cassetteBytes: number;
  serverMode: boolean;
  onPatch: (patch: Partial<EnvironmentDefinition>) => void;
  onResetSession: () => void;
  onClear: () => void;
  onRotateToken: () => void;
  onDownload: () => void;
  onUpload: (file: File) => void;
};

export function TrafficPanel(props: TrafficPanelProps) {
  const { env } = props;
  const mode = env.trafficMode ?? 'mock';
  const chip = trafficChip(env);
  return (
    <>
      <h2 className="section-subtitle">
        Traffic (unmatched REST){' '}
        <span className={`chip${mode === 'mock' ? '' : ' active'}`} data-testid="traffic-chip">
          {chip.label}
        </span>
        <InfoTip label="traffic modes">
          Matched routes always win. Record and replay only apply to unmatched traffic;
          forward-mutate routes are unchanged.
        </InfoTip>
        <InfoTip label="secret redaction" testId="redaction-notice">
          {redactionNotice()}
        </InfoTip>
      </h2>
      <div className="grid-3">
        <div className="field">
          <label>Mode</label>
          <Select
            value={mode}
            onChange={(e) => props.onPatch({ trafficMode: e.target.value as TrafficMode })}
          >
            <option value="mock">Mock</option>
            <option value="record">Record</option>
            <option value="replay">Replay</option>
          </Select>
        </div>
        <div className="field">
          <label>Cassette target URL</label>
          <input
            value={env.cassetteTargetBaseUrl ?? ''}
            onChange={(e) => props.onPatch({ cassetteTargetBaseUrl: e.target.value })}
            placeholder="https://api.example.com"
            disabled={mode !== 'record'}
          />
          {mode === 'record' && !(env.cassetteTargetBaseUrl ?? '').trim() ? (
            <p className="muted field-hint">Required in Record mode.</p>
          ) : null}
        </div>
        <div className="field">
          <label>Replay matching</label>
          <Select
            value={env.cassetteMatchMode ?? 'occurrence'}
            onChange={(e) =>
              props.onPatch({ cassetteMatchMode: e.target.value as CassetteMatchMode })
            }
          >
            <option value="occurrence">Occurrence (default)</option>
            <option value="strict">Strict order</option>
          </Select>
        </div>
        <div className="field">
          <FieldLabel tip="The request journal is always restored (marked restored).">
            After an owner restart
          </FieldLabel>
          <Select
            value={env.restoreRuntimeState ? 'restore' : 'reset'}
            onChange={(e) => props.onPatch({ restoreRuntimeState: e.target.value === 'restore' })}
          >
            <option value="reset">Reset scenarios and sequences</option>
            <option value="restore">Restore scenarios and sequences</option>
          </Select>
        </div>
        <div className="field">
          <label>Cassette</label>
          <div className="row" style={{ gap: '0.35rem', flexWrap: 'wrap' }}>
            <span className="muted" data-testid="cassette-stats">
              {props.cassetteCount} entries · {(props.cassetteBytes / 1024).toFixed(1)} KB
            </span>
            <button type="button" className="btn ghost sm" onClick={props.onResetSession}>
              Reset session
            </button>
            <button type="button" className="btn ghost sm" onClick={props.onClear}>
              Clear
            </button>
            {props.serverMode ? (
              <button type="button" className="btn ghost sm" onClick={props.onRotateToken}>
                Rotate env token
              </button>
            ) : null}
            <button type="button" className="btn ghost sm" onClick={props.onDownload}>
              Download
            </button>
            <label className="btn ghost sm" style={{ cursor: 'pointer' }}>
              Upload
              <input
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) props.onUpload(file);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        </div>
      </div>
    </>
  );
}
