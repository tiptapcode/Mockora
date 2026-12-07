'use client';

import {
  type EnvironmentDefinition,
  type EnvironmentProtocols,
  type ProtocolWorkspaceKind
} from '@mockora/shared';
import { useEffect } from 'react';
import { FileImportButton } from './FileImportButton';
import { ProtocolEditors } from './ProtocolEditors';
import { ProtocolTryIt } from './ProtocolTryIt';
import { Select } from './ui/Select';

export type { ProtocolWorkspaceKind };

const COPY: Record<
  ProtocolWorkspaceKind,
  { title: string; blurb: string; enableLabel: string; addLabel: string }
> = {
  graphql: {
    title: 'GraphQL',
    blurb:
      'One GraphQL endpoint (path below). Add as many operation mocks as you need.',
    enableLabel: 'Start GraphQL mock',
    addLabel: 'Add operation'
  },
  soap: {
    title: 'SOAP',
    blurb:
      'One SOAP endpoint (path below). Add as many operation mocks as you need.',
    enableLabel: 'Start SOAP mock',
    addLabel: 'Add operation'
  },
  grpc: {
    title: 'gRPC',
    blurb:
      'One gRPC server (port below). Add as many RPC method mocks as you need.',
    enableLabel: 'Start gRPC mock',
    addLabel: 'Add method'
  }
};

export function ProtocolWorkspace(props: {
  kind: ProtocolWorkspaceKind;
  env: EnvironmentDefinition;
  protocols: EnvironmentProtocols;
  onChange: (next: EnvironmentProtocols) => void;
  onSave: () => void;
  onEnable: () => void;
  onAddItem: () => void;
  selectedItemId?: string | null;
  onSelectItem?: (id: string | null) => void;
  busy?: boolean;
  baseUrl?: string;
  grpcPort?: number;
  running?: boolean;
}) {
  const { kind, protocols, onChange } = props;
  const copy = COPY[kind];
  const enabled =
    kind === 'graphql'
      ? protocols.graphql.enabled
      : kind === 'soap'
        ? protocols.soap.enabled
        : protocols.grpc.enabled;

  // Hooks before any early return (rules-of-hooks): toggling a protocol on
  // used to change the hook count between renders.
  useEffect(() => {
    if (!props.selectedItemId) return;
    const el = document.getElementById(`protocol-item-${props.selectedItemId}`);
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [props.selectedItemId]);

  if (!enabled) {
    return (
      <div className="panel-empty fade-in">
        <p className="panel-empty-title">{copy.title} is off</p>
        <p className="muted">{copy.blurb}</p>
        <button
          type="button"
          className="btn primary"
          disabled={props.busy}
          onClick={props.onEnable}
        >
          {copy.enableLabel}
        </button>
      </div>
    );
  }

  return (
    <div className="stack-gap">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h1 className="section-title">{copy.title}</h1>
          <p className="muted" style={{ margin: '0.25rem 0 0' }}>
            {copy.blurb}
          </p>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn ghost"
            disabled={props.busy}
            onClick={props.onAddItem}
          >
            + {copy.addLabel}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={props.busy}
            onClick={props.onSave}
          >
            Save {copy.title}
          </button>
        </div>
      </div>

      {kind === 'graphql' ? (
        <div className="grid-3">
          <div className="field">
            <label>Path</label>
            <input
              value={protocols.graphql.path}
              onChange={(e) =>
                onChange({
                  ...protocols,
                  graphql: { ...protocols.graphql, path: e.target.value }
                })
              }
            />
          </div>
          <div className="field">
            <label>Introspection</label>
            <Select
              value={protocols.graphql.introspection === false ? 'no' : 'yes'}
              onChange={(e) =>
                onChange({
                  ...protocols,
                  graphql: {
                    ...protocols.graphql,
                    introspection: e.target.value === 'yes'
                  }
                })
              }
            >
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </Select>
          </div>
          <div className="field">
            <label>Enabled</label>
            <Select
              value="yes"
              onChange={(e) => {
                if (e.target.value === 'no') {
                  onChange({
                    ...protocols,
                    graphql: { ...protocols.graphql, enabled: false }
                  });
                }
              }}
            >
              <option value="yes">Yes</option>
              <option value="no">No (disable)</option>
            </Select>
          </div>
        </div>
      ) : null}

      {kind === 'soap' ? (
        <div className="grid-2">
          <div className="field">
            <label>Path</label>
            <input
              value={protocols.soap.path}
              onChange={(e) =>
                onChange({
                  ...protocols,
                  soap: { ...protocols.soap, path: e.target.value }
                })
              }
            />
          </div>
          <div className="field">
            <label>Enabled</label>
            <Select
              value="yes"
              onChange={(e) => {
                if (e.target.value === 'no') {
                  onChange({
                    ...protocols,
                    soap: { ...protocols.soap, enabled: false }
                  });
                }
              }}
            >
              <option value="yes">Yes</option>
              <option value="no">No (disable)</option>
            </Select>
          </div>
        </div>
      ) : null}

      {kind === 'grpc' ? (
        <div className="grid-3">
          <div className="field">
            <label>Port (optional)</label>
            <input
              type="number"
              placeholder={`${props.env.port + 1000}`}
              value={protocols.grpc.port ?? ''}
              onChange={(e) =>
                onChange({
                  ...protocols,
                  grpc: {
                    ...protocols.grpc,
                    port: e.target.value
                      ? Number(e.target.value)
                      : undefined
                  }
                })
              }
            />
          </div>
          <div className="field">
            <label>Reflection</label>
            <Select
              value={protocols.grpc.reflection === false ? 'no' : 'yes'}
              onChange={(e) =>
                onChange({
                  ...protocols,
                  grpc: {
                    ...protocols.grpc,
                    reflection: e.target.value === 'yes'
                  }
                })
              }
            >
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </Select>
          </div>
          <div className="field">
            <label>Enabled</label>
            <Select
              value="yes"
              onChange={(e) => {
                if (e.target.value === 'no') {
                  onChange({
                    ...protocols,
                    grpc: { ...protocols.grpc, enabled: false }
                  });
                }
              }}
            >
              <option value="yes">Yes</option>
              <option value="no">No (disable)</option>
            </Select>
          </div>
        </div>
      ) : null}

      {kind === 'graphql' ? (
        <div className="field">
          <div className="responses-bar">
            <label>Schema (SDL)</label>
            <FileImportButton
              accept=".graphql,.gql,.graphqls,text/plain"
              label="Import SDL"
              onText={(text) =>
                onChange({
                  ...protocols,
                  graphql: { ...protocols.graphql, sdl: text }
                })
              }
            />
          </div>
          <textarea
            rows={10}
            value={protocols.graphql.sdl}
            onChange={(e) =>
              onChange({
                ...protocols,
                graphql: { ...protocols.graphql, sdl: e.target.value }
              })
            }
          />
        </div>
      ) : null}

      {kind === 'grpc' ? (
        <>
          <div className="field">
            <label>gRPC TLS</label>
            <Select
              value={protocols.grpc.tls?.enabled ? 'yes' : 'no'}
              onChange={(e) =>
                onChange({
                  ...protocols,
                  grpc: {
                    ...protocols.grpc,
                    tls: {
                      ...(protocols.grpc.tls ?? { enabled: false }),
                      enabled: e.target.value === 'yes'
                    }
                  }
                })
              }
            >
              <option value="no">No</option>
              <option value="yes">Yes</option>
            </Select>
          </div>
          {protocols.grpc.tls?.enabled ? (
            <div className="grid-3">
              <div className="field">
                <label>Cert path</label>
                <input
                  value={protocols.grpc.tls.certPath ?? ''}
                  onChange={(e) =>
                    onChange({
                      ...protocols,
                      grpc: {
                        ...protocols.grpc,
                        tls: {
                          ...protocols.grpc.tls!,
                          certPath: e.target.value || undefined
                        }
                      }
                    })
                  }
                />
              </div>
              <div className="field">
                <label>Key path</label>
                <input
                  value={protocols.grpc.tls.keyPath ?? ''}
                  onChange={(e) =>
                    onChange({
                      ...protocols,
                      grpc: {
                        ...protocols.grpc,
                        tls: {
                          ...protocols.grpc.tls!,
                          keyPath: e.target.value || undefined
                        }
                      }
                    })
                  }
                />
              </div>
              <div className="field">
                <label>Client CA (mTLS)</label>
                <input
                  value={protocols.grpc.tls.caPath ?? ''}
                  onChange={(e) =>
                    onChange({
                      ...protocols,
                      grpc: {
                        ...protocols.grpc,
                        tls: {
                          ...protocols.grpc.tls!,
                          caPath: e.target.value || undefined
                        }
                      }
                    })
                  }
                />
              </div>
            </div>
          ) : null}
          <div className="field">
            <div className="responses-bar">
              <label>Proto</label>
              <FileImportButton
                accept=".proto,text/plain"
                label="Import .proto"
                onText={(text) =>
                  onChange({
                    ...protocols,
                    grpc: { ...protocols.grpc, proto: text }
                  })
                }
              />
            </div>
            <textarea
              rows={10}
              value={protocols.grpc.proto}
              onChange={(e) =>
                onChange({
                  ...protocols,
                  grpc: { ...protocols.grpc, proto: e.target.value }
                })
              }
            />
          </div>
        </>
      ) : null}

      <ProtocolEditors
        protocols={protocols}
        onChange={onChange}
        kind={kind}
        selectedItemId={props.selectedItemId}
        onSelectItem={props.onSelectItem}
      />

      <ProtocolTryIt
        protocols={protocols}
        baseUrl={props.baseUrl}
        grpcPort={props.grpcPort}
        running={props.running}
        only={kind}
      />
    </div>
  );
}

