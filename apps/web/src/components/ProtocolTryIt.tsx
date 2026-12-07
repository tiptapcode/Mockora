'use client';

import { useMemo, useState } from 'react';
import type { EnvironmentProtocols } from '@mockora/shared';
import { getStoredApiKey } from '@/lib/api';
import { useToast } from './feedback/Toast';
import { Select } from './ui/Select';

type ProtocolTab = 'graphql' | 'soap' | 'grpc';

export function ProtocolTryIt(props: {
  protocols: EnvironmentProtocols;
  /** REST mock base, e.g. http://127.0.0.1:4010 */
  baseUrl?: string;
  grpcPort?: number;
  running?: boolean;
  /** Lock to one protocol (hides chip switcher). */
  only?: ProtocolTab;
}) {
  const toast = useToast();
  const enabledTabs = useMemo(() => {
    if (props.only) return [props.only];
    const tabs: ProtocolTab[] = [];
    if (props.protocols.graphql.enabled) tabs.push('graphql');
    if (props.protocols.soap.enabled) tabs.push('soap');
    if (props.protocols.grpc.enabled) tabs.push('grpc');
    return tabs;
  }, [props.protocols, props.only]);

  const [tab, setTab] = useState<ProtocolTab>(
    props.only ?? enabledTabs[0] ?? 'graphql'
  );
  const active = props.only
    ? props.only
    : enabledTabs.includes(tab)
      ? tab
      : enabledTabs[0];

  const [gqlQuery, setGqlQuery] = useState(
    'query Hello {\n  hello\n}'
  );
  const [gqlVars, setGqlVars] = useState('{}');
  const [soapBody, setSoapBody] = useState(`<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <GetQuote><symbol>MOCK</symbol></GetQuote>
  </soap:Body>
</soap:Envelope>`);
  const [soapAction, setSoapAction] = useState('GetQuote');
  const [grpcService, setGrpcService] = useState(
    props.protocols.grpc.methods[0]?.service ?? 'helloworld.Greeter'
  );
  const [grpcMethod, setGrpcMethod] = useState(
    props.protocols.grpc.methods[0]?.method ?? 'SayHello'
  );
  const [grpcRequest, setGrpcRequest] = useState('{\n  "name": "Mockora"\n}');
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);

  if (!enabledTabs.length) return null;

  async function sendGraphql() {
    if (!props.baseUrl) {
      setResult('Start the mock to try GraphQL.');
      return;
    }
    setBusy(true);
    try {
      let variables: Record<string, unknown> | undefined;
      try {
        variables = JSON.parse(gqlVars) as Record<string, unknown>;
      } catch {
        setResult('Variables must be valid JSON.');
        return;
      }
      const path = props.protocols.graphql.path || '/graphql';
      const headers: Record<string, string> = {
        'content-type': 'application/json'
      };
      const key = getStoredApiKey();
      if (key) headers.Authorization = `Bearer ${key}`;
      const res = await fetch(`${props.baseUrl.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: gqlQuery, variables })
      });
      const text = await res.text();
      setResult(`${res.status}\n${text}`);
    } catch (err) {
      setResult(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  async function sendSoap() {
    if (!props.baseUrl) {
      setResult('Start the mock to try SOAP.');
      return;
    }
    setBusy(true);
    try {
      const path = props.protocols.soap.path || '/soap';
      const headers: Record<string, string> = {
        'content-type': 'text/xml; charset=utf-8'
      };
      if (soapAction) headers.SOAPAction = `"${soapAction}"`;
      const key = getStoredApiKey();
      if (key) headers.Authorization = `Bearer ${key}`;
      const res = await fetch(`${props.baseUrl.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers,
        body: soapBody
      });
      const text = await res.text();
      setResult(`${res.status}\n${text}`);
    } catch (err) {
      setResult(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  function copyGrpcurl() {
    const port = props.grpcPort;
    if (!port) {
      toast.error('Start the mock to get a gRPC port');
      return;
    }
    const tls = props.protocols.grpc.tls?.enabled;
    const cmd = [
      'grpcurl',
      tls ? '' : '-plaintext',
      `-d '${grpcRequest.replace(/\s+/g, ' ').trim()}'`,
      `127.0.0.1:${port}`,
      `${grpcService}/${grpcMethod}`
    ]
      .filter(Boolean)
      .join(' ');
    void navigator.clipboard.writeText(cmd).then(
      () => toast.success('grpcurl copied'),
      () => toast.error('Could not copy')
    );
    setResult(
      props.running
        ? `Copied grpcurl. Run locally against 127.0.0.1:${port}\n\n${cmd}`
        : 'Start the mock, then run the copied grpcurl command.'
    );
  }

  return (
    <div className="card-block protocol-tryit">
      <div className="responses-bar">
        <h3 className="section-subtitle" style={{ margin: 0 }}>
          {props.only ? `Try ${props.only}` : 'Try protocols'}
        </h3>
        {!props.only ? (
          <div className="row">
            {enabledTabs.map((id) => (
              <button
                key={id}
                type="button"
                className={`chip ${active === id ? 'active' : ''}`}
                onClick={() => setTab(id)}
              >
                {id}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {active === 'graphql' ? (
        <div className="stack-gap">
          <div className="field">
            <label>Query</label>
            <textarea rows={6} value={gqlQuery} onChange={(e) => setGqlQuery(e.target.value)} />
          </div>
          <div className="field">
            <label>Variables JSON</label>
            <textarea rows={3} value={gqlVars} onChange={(e) => setGqlVars(e.target.value)} />
          </div>
          <button type="button" className="btn cta sm" disabled={busy} onClick={() => void sendGraphql()}>
            {busy ? 'Sending…' : 'Send GraphQL'}
          </button>
        </div>
      ) : null}

      {active === 'soap' ? (
        <div className="stack-gap">
          <div className="field">
            <label>SOAPAction</label>
            <input value={soapAction} onChange={(e) => setSoapAction(e.target.value)} />
          </div>
          <div className="field">
            <label>Envelope XML</label>
            <textarea rows={8} value={soapBody} onChange={(e) => setSoapBody(e.target.value)} />
          </div>
          <button type="button" className="btn cta sm" disabled={busy} onClick={() => void sendSoap()}>
            {busy ? 'Sending…' : 'Send SOAP'}
          </button>
        </div>
      ) : null}

      {active === 'grpc' ? (
        <div className="stack-gap">
          <div className="grid-2">
            <div className="field">
              <label>Service</label>
              <Select
                value={grpcService}
                onChange={(e) => setGrpcService(e.target.value)}
              >
                {[...new Set(props.protocols.grpc.methods.map((m) => m.service))].map(
                  (s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  )
                )}
              </Select>
            </div>
            <div className="field">
              <label>Method</label>
              <Select
                value={grpcMethod}
                onChange={(e) => setGrpcMethod(e.target.value)}
              >
                {props.protocols.grpc.methods
                  .filter((m) => m.service === grpcService)
                  .map((m) => (
                    <option key={m.id} value={m.method}>
                      {m.method}
                    </option>
                  ))}
              </Select>
            </div>
          </div>
          <div className="field">
            <label>Request JSON</label>
            <textarea
              rows={5}
              value={grpcRequest}
              onChange={(e) => setGrpcRequest(e.target.value)}
            />
          </div>
          <p className="muted" style={{ margin: 0, fontSize: '0.78rem' }}>
            Browser cannot speak native gRPC — copy a grpcurl command
            {props.grpcPort ? ` (port ${props.grpcPort})` : ''}.
          </p>
          <button type="button" className="btn cta sm" onClick={copyGrpcurl}>
            Copy grpcurl
          </button>
        </div>
      ) : null}

      {result ? <pre className="tryit-result">{result}</pre> : null}
    </div>
  );
}
