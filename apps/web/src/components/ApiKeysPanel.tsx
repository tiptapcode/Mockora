'use client';

import type { ApiKeyRecord, AuthRole, Organization, Workspace } from '@mockora/shared';
import { useEffect, useState } from 'react';
import { InfoTip } from './ui/InfoTip';
import {
  createApiKey,
  listApiKeys,
  revokeApiKey
} from '@/lib/api';
import { Select } from './ui/Select';

const ROLES: AuthRole[] = ['admin', 'editor', 'viewer'];

export function ApiKeysPanel(props: {
  organizations: Organization[];
  workspaces: Workspace[];
  canAdmin: boolean;
  onToast: (kind: 'ok' | 'fail', title: string, description?: string) => void;
}) {
  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('studio');
  const [role, setRole] = useState<AuthRole>('editor');
  const [organizationId, setOrganizationId] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [secret, setSecret] = useState<string | null>(null);

  const scopedWorkspaces = organizationId
    ? props.workspaces.filter((w) => w.organizationId === organizationId)
    : props.workspaces;

  async function reload() {
    const data = await listApiKeys();
    setKeys(data.keys);
  }

  useEffect(() => {
    if (!props.canAdmin) return;
    reload().catch((err) =>
      props.onToast(
        'fail',
        'Could not load API keys',
        err instanceof Error ? err.message : undefined
      )
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.canAdmin]);

  if (!props.canAdmin) {
    return (
      <div className="stack-gap">
        <h1 className="section-title">API keys</h1>
        <p className="muted">
          Admin role required to create or revoke keys. Paste an existing key in
          the Key field in the top bar.
        </p>
      </div>
    );
  }

  return (
    <div className="stack-gap">
      <h1 className="section-title">
        API keys
        <InfoTip label="API keys">Scoped keys for Studio and API access. The full secret is shown once, on create.</InfoTip>
      </h1>

      {secret ? (
        <div className="keys-secret-banner">
          <strong>New key secret</strong>
          <code className="keys-secret">{secret}</code>
          <button
            className="btn ghost sm"
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(secret).then(
                () => props.onToast('ok', 'Secret copied'),
                () => props.onToast('fail', 'Could not copy')
              );
            }}
          >
            Copy
          </button>
          <button
            className="btn ghost sm"
            type="button"
            onClick={() => setSecret(null)}
          >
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
          <label>Role</label>
          <Select
            value={role}
            onChange={(e) => setRole(e.target.value as AuthRole)}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </Select>
        </div>
        <div className="field">
          <label>Org scope (optional)</label>
          <Select
            value={organizationId}
            onChange={(e) => {
              setOrganizationId(e.target.value);
              setWorkspaceId('');
            }}
          >
            <option value="">All organizations</option>
            {props.organizations.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="field">
          <label>Workspace scope (optional)</label>
          <Select
            value={workspaceId}
            onChange={(e) => setWorkspaceId(e.target.value)}
          >
            <option value="">All workspaces</option>
            {scopedWorkspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <button
        className="btn primary"
        type="button"
        disabled={busy || !name.trim()}
        onClick={() => {
          setBusy(true);
          createApiKey({
            name: name.trim(),
            role,
            organizationId: organizationId || undefined,
            workspaceId: workspaceId || undefined
          })
            .then(async (created) => {
              setSecret(created.secret);
              await reload();
              props.onToast('ok', 'API key created', created.key.name);
            })
            .catch((err) =>
              props.onToast(
                'fail',
                'Create key failed',
                err instanceof Error ? err.message : undefined
              )
            )
            .finally(() => setBusy(false));
        }}
      >
        Create key
      </button>

      <div className="keys-list">
        {keys.length === 0 ? (
          <p className="muted">No keys yet.</p>
        ) : (
          keys.map((key) => (
            <div key={key.id} className="keys-row">
              <div>
                <div className="keys-row-title">
                  {key.name}{' '}
                  <span className="meta-inline">{key.role}</span>
                </div>
                <div className="muted keys-row-meta">
                  {key.keyPrefix}… ·{' '}
                  {key.workspaceId
                    ? 'workspace-scoped'
                    : key.organizationId
                      ? 'org-scoped'
                      : 'unscoped'}
                  {key.lastUsedAt
                    ? ` · last used ${new Date(key.lastUsedAt).toLocaleString()}`
                    : ''}
                </div>
              </div>
              <button
                className="btn ghost sm danger-quiet"
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  revokeApiKey(key.id)
                    .then(async () => {
                      await reload();
                      props.onToast('ok', 'Key revoked', key.name);
                    })
                    .catch((err) =>
                      props.onToast(
                        'fail',
                        'Revoke failed',
                        err instanceof Error ? err.message : undefined
                      )
                    )
                    .finally(() => setBusy(false));
                }}
              >
                Revoke
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
