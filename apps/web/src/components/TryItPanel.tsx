'use client';

import { memo, useMemo, useState } from 'react';
import type { RouteRequestSample } from '@mockora/shared';
import { getStoredApiKey } from '@/lib/api';
import { buildCurlCommand, joinUrl, studioOrigin, TOKEN_ENV } from '@/lib/curl';
import {
  HIDDEN_BODY_METHODS,
  editorLanguageForContentType,
  sendsBody,
  tryItHeaders,
  usePathParams,
  useTryItDraft
} from '@/lib/try-it';
import { useToast } from './feedback/Toast';
import { CodeEditor } from './CodeEditor';

type CurlTarget = 'gateway' | 'direct';

function TryItPanelImpl(props: {
  baseUrl?: string;
  /** Absolute gateway base, e.g. http://host:3000/m/:envId */
  gatewayBaseUrl?: string;
  method: string;
  path: string;
  endpointPrefix?: string;
  running?: boolean;
  /** Selected route id: switching routes resets the draft (TI-1). */
  routeId: string;
  /** The route's own request sample, e.g. from an OpenAPI requestBody. */
  requestSample?: RouteRequestSample;
}) {
  const toast = useToast();
  const draft = useTryItDraft(props.routeId, props.method, props.requestSample);
  const pathState = usePathParams(props.routeId, props.path, props.requestSample);
  const filledPath = pathState.filled.path;
  const missingParams = pathState.filled.missing;
  const { body, contentType } = draft;
  const headers = useMemo(
    () => tryItHeaders(props.method, { body, contentType }),
    [props.method, body, contentType]
  );
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [target, setTarget] = useState<CurlTarget>('gateway');

  const directUrl = useMemo(() => {
    if (!props.baseUrl) return null;
    return joinUrl(props.baseUrl, filledPath, props.endpointPrefix);
  }, [props.baseUrl, filledPath, props.endpointPrefix]);

  const gatewayUrl = useMemo(() => {
    const base =
      props.gatewayBaseUrl ||
      (typeof window !== 'undefined' ? `${studioOrigin()}/m` : '');
    if (!base) return null;
    return joinUrl(base, filledPath, props.endpointPrefix);
  }, [props.gatewayBaseUrl, filledPath, props.endpointPrefix]);

  const activeTarget: CurlTarget =
    target === 'direct' && directUrl ? 'direct' : 'gateway';
  const activeUrl = activeTarget === 'direct' ? directUrl : gatewayUrl;

  const curlExample = useMemo(() => {
    if (!activeUrl) {
      return props.method === 'WS'
        ? '# Start the mock or wait for gateway URL'
        : '# No URL yet — start the mock or check the gateway path';
    }
    return buildCurlCommand({
      method: props.method,
      url: activeUrl,
      body: sendsBody(props.method, body) ? body : '',
      headers,
      auth: Boolean(getStoredApiKey())
    });
  }, [activeUrl, props.method, body, headers]);

  const primaryUrl = props.running && directUrl ? directUrl : gatewayUrl;

  async function copyExample() {
    if (!activeUrl) {
      toast.error(
        activeTarget === 'direct'
          ? 'Start the mock to get a direct curl'
          : 'Gateway URL unavailable'
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(curlExample);
      setCopied(true);
      toast.success('curl copied', activeUrl);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error('Could not copy to clipboard');
    }
  }

  async function send() {
    if (!primaryUrl) {
      setResult('Start the mock or use the gateway URL.');
      return;
    }
    if (missingParams.length) {
      setResult(`Fill in the path parameter${missingParams.length > 1 ? 's' : ''} (${missingParams.join(', ')}) before sending.`);
      return;
    }
    if (props.method === 'WS') {
      setResult('WebSocket routes — paste the example into websocat / a WS client.');
      return;
    }
    setBusy(true);
    try {
      const init: RequestInit = { method: props.method, headers: { ...headers } };
      const key = getStoredApiKey();
      if (key) {
        (init.headers as Record<string, string>).Authorization = `Bearer ${key}`;
      }
      if (sendsBody(props.method, body)) init.body = body;
      const res = await fetch(primaryUrl, init);
      const text = await res.text();
      let pretty = text;
      try {
        pretty = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // keep raw
      }
      setResult(`${res.status} ${res.statusText}\n\n${pretty}`);
    } catch (error) {
      setResult(error instanceof Error ? error.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tryit card-block">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <strong>Try it</strong>
        <button
          className="btn primary"
          onClick={() => void send()}
          disabled={busy || props.method === 'WS' || missingParams.length > 0}
          title={missingParams.length ? `Fill in ${missingParams.join(', ')} first` : undefined}
        >
          Send {props.method}
        </button>
      </div>

      {pathState.params.length ? (
        <div className="tryit-path-params" data-testid="tryit-path-params">
          <span className="field-label">Path parameters</span>
          {pathState.params.map((p) => (
            <label key={p.name} className="tryit-path-param">
              <code>{p.wildcard ? `*${p.name}` : p.name}</code>
              <input
                aria-label={`Path parameter ${p.name}`}
                data-testid={`tryit-param-${p.name}`}
                value={pathState.values[p.name] ?? ''}
                placeholder={p.optional ? 'optional' : 'required'}
                spellCheck={false}
                onChange={(e) => pathState.setValue(p.name, e.target.value)}
              />
            </label>
          ))}
          {missingParams.length ? (
            <p className="muted curl-example-hint" role="status">
              Fill in {missingParams.join(', ')} to send. Try it never sends a literal placeholder.
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="curl-example">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="field-label">curl example</span>
          <div className="row">
            <button
              type="button"
              className={`chip ${activeTarget === 'gateway' ? 'active' : ''}`}
              onClick={() => setTarget('gateway')}
              disabled={!gatewayUrl}
            >
              Gateway
            </button>
            <button
              type="button"
              className={`chip ${activeTarget === 'direct' ? 'active' : ''}`}
              onClick={() => setTarget('direct')}
              disabled={!directUrl}
              title={directUrl ? undefined : 'Start the mock for a direct :port URL'}
            >
              Direct
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => void copyExample()}
              disabled={!activeUrl}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
        <pre className="curl-example-code" tabIndex={0}>
          {curlExample}
        </pre>
        {activeUrl && curlExample.includes(`$${TOKEN_ENV}`) ? (
          <p className="muted curl-example-hint">
            Set <code>{TOKEN_ENV}</code> to your API key before running it.
          </p>
        ) : null}
        {activeUrl ? (
          <p className="muted curl-example-hint">{activeUrl}</p>
        ) : (
          <p className="muted curl-example-hint">
            {activeTarget === 'direct'
              ? 'Start the mock to generate a direct curl.'
              : 'Gateway URL unavailable.'}
          </p>
        )}
      </div>

      {!HIDDEN_BODY_METHODS.has(props.method) ? (
        <>
          <label className="tryit-content-type">
            <span className="field-label">Content-Type</span>
            <input
              value={contentType}
              onChange={(e) => draft.setContentType(e.target.value)}
              spellCheck={false}
              data-testid="tryit-content-type"
            />
          </label>
          <span className="field-label">Request body</span>
          <CodeEditor
            value={body}
            onChange={draft.setBody}
            language={editorLanguageForContentType(contentType)}
            height={120}
          />
        </>
      ) : (
        <p className="muted">No body for {props.method}</p>
      )}
      <pre className="tryit-result">{result || 'Response will appear here.'}</pre>
    </div>
  );
}

export const TryItPanel = memo(TryItPanelImpl);
