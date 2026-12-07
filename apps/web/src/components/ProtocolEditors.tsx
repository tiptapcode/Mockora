'use client';

import type {
  EnvironmentProtocols,
  GraphQLOperationMock,
  GrpcMethodMock,
  SoapOperationMock
} from '@mockora/shared';
import { FileImportButton } from './FileImportButton';
import { Select } from './ui/Select';

function newId() {
  return crypto.randomUUID();
}

export function ProtocolEditors(props: {
  protocols: EnvironmentProtocols;
  onChange: (next: EnvironmentProtocols) => void;
  /** When set, only render that protocol’s editors (parent gates enable). */
  kind?: 'graphql' | 'soap' | 'grpc';
  selectedItemId?: string | null;
  onSelectItem?: (id: string | null) => void;
}) {
  const { protocols, onChange, kind, selectedItemId, onSelectItem } = props;
  const showGraphql = !kind || kind === 'graphql';
  const showSoap = !kind || kind === 'soap';
  const showGrpc = !kind || kind === 'grpc';

  function patchGraphql(
    patch: Partial<EnvironmentProtocols['graphql']>
  ) {
    onChange({
      ...protocols,
      graphql: { ...protocols.graphql, ...patch }
    });
  }

  function patchSoap(patch: Partial<EnvironmentProtocols['soap']>) {
    onChange({
      ...protocols,
      soap: { ...protocols.soap, ...patch }
    });
  }

  function patchGrpc(patch: Partial<EnvironmentProtocols['grpc']>) {
    onChange({
      ...protocols,
      grpc: { ...protocols.grpc, ...patch }
    });
  }

  function updateGraphqlOp(
    id: string,
    patch: Partial<GraphQLOperationMock>
  ) {
    patchGraphql({
      operations: protocols.graphql.operations.map((op) =>
        op.id === id ? { ...op, ...patch } : op
      )
    });
  }

  function updateSoapOp(id: string, patch: Partial<SoapOperationMock>) {
    patchSoap({
      operations: protocols.soap.operations.map((op) =>
        op.id === id ? { ...op, ...patch } : op
      )
    });
  }

  function updateGrpcMethod(id: string, patch: Partial<GrpcMethodMock>) {
    patchGrpc({
      methods: protocols.grpc.methods.map((m) =>
        m.id === id ? { ...m, ...patch } : m
      )
    });
  }

  return (
    <div className="stack-gap protocol-editors">
      {showGraphql && (kind === 'graphql' || protocols.graphql.enabled) ? (
        <div className="card-block">
          <div className="responses-bar">
            <h3 className="section-subtitle" style={{ margin: 0 }}>
              Operations ({protocols.graphql.operations.length})
            </h3>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                const id = newId();
                patchGraphql({
                  operations: [
                    ...protocols.graphql.operations,
                    {
                      id,
                      operationName: 'NewQuery',
                      operationType: 'query',
                      data: '{\n  \n}',
                      enabled: true
                    }
                  ]
                });
                onSelectItem?.(id);
              }}
            >
              + Add operation
            </button>
          </div>
          {protocols.graphql.operations.length === 0 ? (
            <p className="muted">
              No operations yet. Add one for each query/mutation you want to mock.
            </p>
          ) : (
            protocols.graphql.operations.map((op) => (
              <div
                key={op.id}
                id={`protocol-item-${op.id}`}
                className={`card-block${selectedItemId === op.id ? ' is-selected' : ''}`}
                onClick={() => onSelectItem?.(op.id)}
              >
                <div className="grid-3">
                  <div className="field">
                    <label>Operation name</label>
                    <input
                      value={op.operationName}
                      placeholder="(anonymous)"
                      onChange={(e) =>
                        updateGraphqlOp(op.id, {
                          operationName: e.target.value
                        })
                      }
                    />
                  </div>
                  <div className="field">
                    <label>Type</label>
                    <Select
                      value={op.operationType ?? 'query'}
                      onChange={(e) =>
                        updateGraphqlOp(op.id, {
                          operationType: e.target.value as
                            | 'query'
                            | 'mutation'
                            | 'subscription'
                        })
                      }
                    >
                      <option value="query">query</option>
                      <option value="mutation">mutation</option>
                      <option value="subscription">subscription</option>
                    </Select>
                  </div>
                  <div className="field">
                    <label>Enabled</label>
                    <Select
                      value={op.enabled === false ? 'no' : 'yes'}
                      onChange={(e) =>
                        updateGraphqlOp(op.id, {
                          enabled: e.target.value === 'yes'
                        })
                      }
                    >
                      <option value="yes">Yes</option>
                      <option value="no">No</option>
                    </Select>
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label>Payload mode</label>
                    <Select
                      value={op.raw ? 'raw' : 'data'}
                      onChange={(e) =>
                        updateGraphqlOp(op.id, {
                          raw: e.target.value === 'raw'
                        })
                      }
                    >
                      <option value="data">data object</option>
                      <option value="raw">full GraphQL result</option>
                    </Select>
                  </div>
                  <div className="row" style={{ alignItems: 'flex-end' }}>
                    <button
                      type="button"
                      className="btn danger sm"
                      onClick={() =>
                        patchGraphql({
                          operations: protocols.graphql.operations.filter(
                            (o) => o.id !== op.id
                          )
                        })
                      }
                    >
                      Delete
                    </button>
                  </div>
                </div>
                <div className="field">
                  <label>{op.raw ? 'Full JSON result' : 'Data JSON'}</label>
                  <textarea
                    rows={6}
                    value={op.data}
                    onChange={(e) =>
                      updateGraphqlOp(op.id, { data: e.target.value })
                    }
                  />
                </div>
              </div>
            ))
          )}
        </div>
      ) : null}

      {showSoap && (kind === 'soap' || protocols.soap.enabled) ? (
        <div className="card-block">
          <div className="field">
            <div className="responses-bar">
              <label>WSDL (optional — served at path?wsdl)</label>
              <FileImportButton
                accept=".wsdl,.xml,text/xml,application/xml"
                label="Import WSDL"
                onText={(text) => patchSoap({ wsdl: text })}
              />
            </div>
            <textarea
              rows={6}
              value={protocols.soap.wsdl ?? ''}
              placeholder="Paste or import WSDL document…"
              onChange={(e) => patchSoap({ wsdl: e.target.value })}
            />
          </div>
          <div className="responses-bar">
            <h3 className="section-subtitle" style={{ margin: 0 }}>
              Operations ({protocols.soap.operations.length})
            </h3>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                const id = newId();
                patchSoap({
                  operations: [
                    ...protocols.soap.operations,
                    {
                      id,
                      name: 'NewOperation',
                      soapAction: '',
                      responseXml: `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <NewOperationResponse/>
  </soap:Body>
</soap:Envelope>`,
                      statusCode: 200,
                      enabled: true
                    }
                  ]
                });
                onSelectItem?.(id);
              }}
            >
              + Add operation
            </button>
          </div>
          {protocols.soap.operations.map((op) => (
            <div
              key={op.id}
              id={`protocol-item-${op.id}`}
              className={`card-block${selectedItemId === op.id ? ' is-selected' : ''}`}
              onClick={() => onSelectItem?.(op.id)}
            >
              <div className="grid-3">
                <div className="field">
                  <label>Name</label>
                  <input
                    value={op.name}
                    onChange={(e) =>
                      updateSoapOp(op.id, { name: e.target.value })
                    }
                  />
                </div>
                <div className="field">
                  <label>SOAPAction</label>
                  <input
                    value={op.soapAction ?? ''}
                    placeholder="optional"
                    onChange={(e) =>
                      updateSoapOp(op.id, { soapAction: e.target.value })
                    }
                  />
                </div>
                <div className="field">
                  <label>Status</label>
                  <input
                    type="number"
                    value={op.statusCode ?? 200}
                    onChange={(e) =>
                      updateSoapOp(op.id, {
                        statusCode: Number(e.target.value) || 200
                      })
                    }
                  />
                </div>
              </div>
              <div className="responses-bar">
                <div className="field" style={{ flex: 1 }}>
                  <label>Enabled</label>
                  <Select
                    value={op.enabled === false ? 'no' : 'yes'}
                    onChange={(e) =>
                      updateSoapOp(op.id, {
                        enabled: e.target.value === 'yes'
                      })
                    }
                  >
                    <option value="yes">Yes</option>
                    <option value="no">No</option>
                  </Select>
                </div>
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={() =>
                    patchSoap({
                      operations: protocols.soap.operations.filter(
                        (o) => o.id !== op.id
                      )
                    })
                  }
                >
                  Delete
                </button>
              </div>
              <div className="field">
                <label>Response XML</label>
                <textarea
                  rows={7}
                  value={op.responseXml}
                  onChange={(e) =>
                    updateSoapOp(op.id, { responseXml: e.target.value })
                  }
                />
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {showGrpc && (kind === 'grpc' || protocols.grpc.enabled) ? (
        <div className="card-block">
          <div className="responses-bar">
            <h3 className="section-subtitle" style={{ margin: 0 }}>
              Methods ({protocols.grpc.methods.length})
            </h3>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                const id = newId();
                patchGrpc({
                  methods: [
                    ...protocols.grpc.methods,
                    {
                      id,
                      service: 'helloworld.Greeter',
                      method: 'NewMethod',
                      responseJson: '{\n  "message": ""\n}',
                      enabled: true
                    }
                  ]
                });
                onSelectItem?.(id);
              }}
            >
              + Add method
            </button>
          </div>
          {protocols.grpc.methods.map((m) => (
            <div
              key={m.id}
              id={`protocol-item-${m.id}`}
              className={`card-block${selectedItemId === m.id ? ' is-selected' : ''}`}
              onClick={() => onSelectItem?.(m.id)}
            >
              <div className="grid-3">
                <div className="field">
                  <label>Service</label>
                  <input
                    value={m.service}
                    onChange={(e) =>
                      updateGrpcMethod(m.id, { service: e.target.value })
                    }
                  />
                </div>
                <div className="field">
                  <label>Method</label>
                  <input
                    value={m.method}
                    onChange={(e) =>
                      updateGrpcMethod(m.id, { method: e.target.value })
                    }
                  />
                </div>
                <div className="field">
                  <label>Enabled</label>
                  <Select
                    value={m.enabled === false ? 'no' : 'yes'}
                    onChange={(e) =>
                      updateGrpcMethod(m.id, {
                        enabled: e.target.value === 'yes'
                      })
                    }
                  >
                    <option value="yes">Yes</option>
                    <option value="no">No</option>
                  </Select>
                </div>
              </div>
              <div className="responses-bar">
                <span className="muted" style={{ fontSize: '0.75rem' }}>
                  {m.service}/{m.method}
                </span>
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={() =>
                    patchGrpc({
                      methods: protocols.grpc.methods.filter(
                        (x) => x.id !== m.id
                      )
                    })
                  }
                >
                  Delete
                </button>
              </div>
              <div className="field">
                <label>Response JSON</label>
                <textarea
                  rows={5}
                  value={m.responseJson}
                  onChange={(e) =>
                    updateGrpcMethod(m.id, { responseJson: e.target.value })
                  }
                />
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
