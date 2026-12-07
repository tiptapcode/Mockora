'use client';

import {
  API_TOKEN_DEFAULT_DAYS,
  API_TOKEN_MAX_DAYS,
  API_TOKEN_SCOPES,
  scopesAllowedForRole,
  type ApiKeyRecord,
  type ApiTokenScope,
  type AuthRole,
  type Workspace
} from '@mockora/shared';
import { useEffect, useState } from 'react';
import { InfoTip } from './ui/InfoTip';
import { createApiToken, listApiTokens, revokeApiToken } from '@/lib/api';
import { useConfirm } from './feedback/ConfirmDialog';
import { Select } from './ui/Select';

/** The calls the panel makes (tests pass fakes). */
export type ApiTokensApi = {
  list: typeof listApiTokens;
  create: typeof createApiToken;
  revoke: typeof revokeApiToken;
};
const DEFAULT_API: ApiTokensApi = { list: listApiTokens, create: createApiToken, revoke: revokeApiToken };

const SCOPE_HELP: Record<ApiTokenScope, string> = {
  read: 'environments, routes, logs, cassette summaries',
  write: 'create and edit environments and routes, start and stop mocks',
  traffic: 'record/replay, upstream target, env token, verify and journal',
  destructive: 'deletes and resets (MCP also asks for confirm: true)'
};

const EXPIRY_CHOICES = [7, API_TOKEN_DEFAULT_DAYS, 90, API_TOKEN_MAX_DAYS];

/**
 * MCP spec §8: personal API tokens for the MCP server and scripts. Scopes are
 * capped at the signed-in role; destructive is never pre-selected (S-2).
 */
export function ApiTokensPanel(props: {
  workspaces: Workspace[];
  defaultWorkspaceId: string | null;
  role: AuthRole | null;
  onToast: (kind: 'ok' | 'fail', title: string, description?: string) => void;
  api?: ApiTokensApi;
}) {
  const api = props.api ?? DEFAULT_API;
  const confirm = useConfirm();
  const [tokens, setTokens] = useState<ApiKeyRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('cursor-mcp');
  const [scopes, setScopes] = useState<ApiTokenScope[]>(['read']);
  const [days, setDays] = useState(API_TOKEN_DEFAULT_DAYS);
  const [workspaceId, setWorkspaceId] = useState(props.defaultWorkspaceId ?? props.workspaces[0]?.id ?? '');
  const [secret, setSecret] = useState<string | null>(null);
  const allowed = props.role ? scopesAllowedForRole(props.role) : [];

  const fail = (title: string) => (err: unknown) =>
    props.onToast('fail', title, err instanceof Error ? err.message : undefined);

  async function reload() {
    setTokens((await api.list()).tokens);
  }

  useEffect(() => {
    if (!props.role) return;
    reload().catch(fail('Could not load API tokens'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.role]);

  if (!props.role) {
    return (
      <div className="stack-gap">
        <h1 className="section-title">API tokens</h1>
        <p className="muted">
          Sign in to create personal API tokens. Mockora desktop needs no token: the MCP server reads the local token file.
        </p>
      </div>
    );
  }

  return (
    <div className="stack-gap">
      <h1 className="section-title">
        API tokens
        <InfoTip label="API tokens">
          Personal tokens for the Mockora MCP server (Cursor plugin) and scripts. Set one as{' '}
          <code>MOCKORA_TOKEN</code>. The secret is shown once; grant only the scopes you need.
        </InfoTip>
      </h1>

      {secret ? (
        <div className="keys-secret-banner">
          <strong>New token (shown once)</strong>
          <code className="keys-secret">{secret}</code>
          <button
            className="btn ghost sm"
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(secret).then(
                () => props.onToast('ok', 'Token copied'),
                () => props.onToast('fail', 'Could not copy')
              );
            }}
          >
            Copy
          </button>
          <button className="btn ghost sm" type="button" onClick={() => setSecret(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="keys-create grid-2">
        <div className="field">
          <label>Name</label>
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label>Workspace</label>
          <Select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
            {props.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="field">
          <label>Expires after</label>
          <Select value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
            {EXPIRY_CHOICES.map((d) => (
              <option key={d} value={d}>
                {`${d} days`}
              </option>
            ))}
          </Select>
        </div>
        <div className="field">
          <label>Scopes</label>
          {props.role !== 'admin' ? (
            <p className="muted small" data-testid="token-role-hint">
              Tokens are limited to your role ({props.role}).
            </p>
          ) : null}
          {API_TOKEN_SCOPES.map((s) => (
            <label key={s} className="row" title={SCOPE_HELP[s]}>
              <input
                type="checkbox"
                checked={scopes.includes(s)}
                disabled={!allowed.includes(s)}
                onChange={(e) =>
                  setScopes((cur) => (e.target.checked ? [...cur, s] : cur.filter((x) => x !== s)))
                }
              />{' '}
              <span>
                <strong>{s}</strong> <span className="muted">· {SCOPE_HELP[s]}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
      <button
        className="btn primary"
        type="button"
        disabled={busy || !name.trim() || !workspaceId || scopes.length === 0}
        onClick={() => {
          setBusy(true);
          api.create({ name: name.trim(), scopes, workspaceId, expiresInDays: days })
            .then(async (created) => {
              setSecret(created.secret);
              setScopes(['read']);
              await reload();
              props.onToast('ok', 'API token created', created.token.name);
            })
            .catch(fail('Create token failed'))
            .finally(() => setBusy(false));
        }}
      >
        Create token
      </button>

      <div className="keys-list">
        {tokens.length === 0 ? (
          <p className="muted">No tokens yet.</p>
        ) : (
          tokens.map((t) => {
            const expired = t.expiresAt ? new Date(t.expiresAt).getTime() < Date.now() : false;
            return (
              <div key={t.id} className="keys-row">
                <div>
                  <div className="keys-row-title">
                    {t.name} <span className="meta-inline">{(t.scopes ?? []).join(', ') || t.role}</span>
                    {expired ? <span className="meta-inline"> expired</span> : null}
                  </div>
                  <div className="muted keys-row-meta">
                    {t.keyPrefix}…
                    {t.createdBy ? ` · created by ${t.createdBy}` : ''}
                    {t.expiresAt ? ` · expires ${new Date(t.expiresAt).toLocaleDateString()}` : ''}
                    {` · last used ${t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'never'}`}
                  </div>
                </div>
                <button
                  className="btn ghost sm danger-quiet"
                  type="button"
                  disabled={busy}
                  aria-label={`Revoke ${t.name}`}
                  onClick={async () => {
                    // L9: revoking cuts off every client using the token at once
                    const approved = await confirm({
                      title: `Revoke token “${t.name}”?`,
                      description:
                        'Anything using this token (the Cursor MCP server, scripts) stops working immediately. This cannot be undone.',
                      confirmLabel: 'Revoke token',
                      danger: true
                    });
                    if (!approved) return;
                    setBusy(true);
                    api
                      .revoke(t.id)
                      .then(async () => {
                        await reload();
                        props.onToast('ok', 'Token revoked', t.name);
                      })
                      .catch(fail('Revoke failed'))
                      .finally(() => setBusy(false));
                  }}
                >
                  Revoke
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
