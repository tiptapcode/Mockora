'use client';

import type { AuditEntry } from '@mockora/shared';
import { useEffect, useState } from 'react';
import { InfoTip } from './ui/InfoTip';
import { listAudit } from '@/lib/api';

const PAGE = 100;

/** MCP spec §8 / S-6: every write made with an API token, newest first (admin only). */
export function AuditPanel(props: {
  canAdmin: boolean;
  environmentId: string | null;
  onToast: (kind: 'ok' | 'fail', title: string, description?: string) => void;
}) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [onlyThisEnv, setOnlyThisEnv] = useState(false);
  const [more, setMore] = useState(false);
  const envFilter = onlyThisEnv && props.environmentId ? props.environmentId : undefined;

  async function load(before?: string) {
    const { entries: page } = await listAudit({ limit: PAGE, before, environmentId: envFilter });
    setEntries((cur) => (before ? [...cur, ...page] : page));
    setMore(page.length === PAGE);
  }

  useEffect(() => {
    if (!props.canAdmin) return;
    load().catch((err) => props.onToast('fail', 'Could not load audit log', err instanceof Error ? err.message : undefined));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.canAdmin, envFilter]);

  if (!props.canAdmin) {
    return (
      <div className="stack-gap">
        <h1 className="section-title">Audit</h1>
        <p className="muted">Admin role required.</p>
      </div>
    );
  }

  return (
    <div className="stack-gap">
      <h1 className="section-title">
        Audit
        <InfoTip label="audit log">Writes made with API tokens (MCP and scripts), newest first. Denied calls are listed too.</InfoTip>
      </h1>
      {props.environmentId ? (
        <label className="row">
          <input type="checkbox" checked={onlyThisEnv} onChange={(e) => setOnlyThisEnv(e.target.checked)} /> Only this
          environment
        </label>
      ) : null}
      <div className="keys-list">
        {entries.length === 0 ? (
          <p className="muted">No token writes yet.</p>
        ) : (
          entries.map((e) => (
            <div key={e.id} className="keys-row">
              <div>
                <div className="keys-row-title">
                  {`${e.method} ${e.path}`} <span className="meta-inline">{e.result} · {e.status}</span>
                </div>
                <div className="muted keys-row-meta">
                  {new Date(e.at).toLocaleString()} · {e.tokenName ?? e.tokenId ?? 'unknown token'}
                  {e.actor ? ` · ${e.actor}` : ''}
                  {e.tool ? (
                    <span title="Sent by the MCP client in X-Mockora-Tool; not verified by the API">
                      {` · tool ${e.tool} (client-reported)`}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          ))
        )}
      </div>
      {more ? (
        <button
          className="btn ghost"
          type="button"
          onClick={() => {
            const last = entries[entries.length - 1];
            if (last) void load(last.at);
          }}
        >
          Load older
        </button>
      ) : null}
    </div>
  );
}
