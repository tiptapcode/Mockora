'use client';

import type { AuthRole, EnvironmentDefinition, Invitation, Organization, ResourceMember, Workspace } from '@mockora/shared';
import { useEffect, useState } from 'react';
import {
  errorMessage,
  getEmailSettings,
  listInvitations,
  resendInvitation,
  revokeInvitation,
  type EmailSettings
} from '@/lib/api';
import type { SettingsSection } from '@/lib/studio-path';
import {
  invitationEmailUnavailableCopy,
  invitationsUnavailableCopy,
  tokensUnavailableCopy
} from '@/lib/sharing-copy';
import { ApiKeysPanel } from './ApiKeysPanel';
import { resendToast } from './ShareDialog';
import { ApiTokensPanel } from './ApiTokensPanel';
import { AuditPanel } from './AuditPanel';

type Toast = (kind: 'ok' | 'fail', title: string, description?: string) => void;

export type SettingsUser = { sub: string; email: string | null; name: string | null; provider: string } | null;

/** The calls the view makes (tests pass fakes). */
export type SettingsApi = {
  listInvitations: typeof listInvitations;
  revokeInvitation: typeof revokeInvitation;
  resendInvitation: typeof resendInvitation;
  getEmailSettings: typeof getEmailSettings;
};
const DEFAULT_API: SettingsApi = { listInvitations, revokeInvitation, resendInvitation, getEmailSettings };

export const SETTINGS_LABELS: Record<SettingsSection, string> = {
  profile: 'Profile',
  'api-keys': 'API keys & tokens',
  members: 'Members & invites',
  email: 'Email delivery',
  audit: 'Audit'
};

/**
 * ST-1: app-wide settings (gear in the chrome). API keys, tokens and the
 * audit log are account- and org-level, so they live here rather than on an
 * environment's tabs.
 */
export function SettingsView(props: {
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  onClose: () => void;
  role: AuthRole | null;
  authRequired: boolean;
  tokensEnabled: boolean;
  sharingEnabled: boolean;
  /** When true, invitation and token copy talks about the desktop app. */
  desktopMode?: boolean;
  user: SettingsUser;
  organizations: Organization[];
  workspaces: Workspace[];
  /** leftover: Members shows environment and folder names, not ids */
  environments?: EnvironmentDefinition[];
  selectedWorkspaceId: string | null;
  selectedEnvId: string | null;
  onToast: Toast;
  api?: SettingsApi;
}) {
  const api = props.api ?? DEFAULT_API;
  const isAdmin = props.role === 'admin';
  const sections: SettingsSection[] = ['profile', 'api-keys', 'members', 'email', 'audit'];

  return (
    <div className="settings-view" data-testid="settings-view">
      <nav className="settings-nav" aria-label="Settings sections">
        {sections.map((s) => (
          <button
            key={s}
            type="button"
            className={`chrome-menu-item${props.section === s ? ' active' : ''}`}
            aria-current={props.section === s ? 'page' : undefined}
            onClick={() => props.onSection(s)}
          >
            {SETTINGS_LABELS[s]}
          </button>
        ))}
        <button type="button" className="btn ghost sm" onClick={props.onClose}>
          ← Back to Studio
        </button>
      </nav>
      <section className="stack-gap" aria-label={SETTINGS_LABELS[props.section]}>
        {props.section === 'profile' ? <ProfileSection {...props} /> : null}
        {props.section === 'api-keys' ? (
          <>
            <ApiKeysPanel
              organizations={props.organizations}
              workspaces={props.workspaces}
              canAdmin={isAdmin}
              onToast={props.onToast}
            />
            {props.tokensEnabled ? (
              <ApiTokensPanel
                workspaces={props.workspaces}
                defaultWorkspaceId={props.selectedWorkspaceId}
                role={props.role}
                onToast={props.onToast}
              />
            ) : (
              <div className="stack-gap">
                <h1 className="section-title">API tokens</h1>
                <p className="muted">{tokensUnavailableCopy(Boolean(props.desktopMode))}</p>
              </div>
            )}
          </>
        ) : null}
        {props.section === 'members' ? (
          <MembersSection sharingEnabled={props.sharingEnabled} desktopMode={Boolean(props.desktopMode)} isAdmin={isAdmin} onToast={props.onToast} api={api} label={(m) => memberResourceLabel(m, props.environments ?? [], props.workspaces)} />
        ) : null}
        {props.section === 'email' ? (
          <EmailSection sharingEnabled={props.sharingEnabled} desktopMode={Boolean(props.desktopMode)} isAdmin={isAdmin} onToast={props.onToast} api={api} />
        ) : null}
        {props.section === 'audit' ? (
          isAdmin ? (
            <AuditPanel canAdmin environmentId={props.selectedEnvId} onToast={props.onToast} />
          ) : (
            <div className="stack-gap">
              <h1 className="section-title">Audit</h1>
              <p className="muted">Only admins can read the audit log.</p>
            </div>
          )
        ) : null}
      </section>
    </div>
  );
}

function ProfileSection(props: { user: SettingsUser; role: AuthRole | null; authRequired: boolean; sharingEnabled: boolean }) {
  const u = props.user;
  return (
    <div className="stack-gap">
      <h1 className="section-title">Profile</h1>
      {u ? (
        <dl className="settings-kv">
          <dt>Name</dt>
          <dd>{u.name || '—'}</dd>
          <dt>Email</dt>
          <dd>{u.email || '—'}</dd>
          <dt>Signed in with</dt>
          <dd>{u.provider === 'oidc' ? 'Single sign-on' : u.provider}</dd>
          <dt>Role</dt>
          <dd>{props.role ?? '—'}</dd>
        </dl>
      ) : (
        <>
          <dl className="settings-kv">
            <dt>Role</dt>
            <dd>{props.role ?? (props.authRequired ? 'not signed in' : 'local (no sign-in)')}</dd>
          </dl>
          <p className="muted">
            {props.authRequired
              ? 'You are using an API key. Sign in with single sign-on to accept invitations and see your profile.'
              : 'This Mockora runs without sign-in, so there is no profile. Everyone on this machine is the owner.'}
          </p>
        </>
      )}
    </div>
  );
}

/**
 * "environment Payments API", "folder Cards in Payments API", "workspace Core". The server
 * names every row (resourceLabel), so another workspace's environment is named too; ids
 * show only for something that no longer exists.
 */
export function memberResourceLabel(
  m: Pick<ResourceMember, 'resourceType' | 'resourceId' | 'environmentId'> & { resourceLabel?: string },
  environments: EnvironmentDefinition[],
  workspaces: Workspace[]
): string {
  if (m.resourceLabel) return `${m.resourceType} ${m.resourceLabel}`;
  if (m.resourceType === 'environment') return `environment ${environments.find((e) => e.id === m.resourceId)?.name ?? m.resourceId}`;
  if (m.resourceType === 'workspace') return `workspace ${workspaces.find((w) => w.id === m.resourceId)?.name ?? m.resourceId}`;
  const env = environments.find((e) => e.id === m.environmentId);
  const folder = env?.folders?.find((f) => f.id === m.resourceId);
  return `folder ${folder?.name ?? m.resourceId}${m.environmentId ? ` in ${env?.name ?? m.environmentId}` : ''}`;
}

function MembersSection(props: {
  sharingEnabled: boolean;
  desktopMode: boolean;
  isAdmin: boolean;
  onToast: Toast;
  api: SettingsApi;
  label?: (m: Pick<ResourceMember, 'resourceType' | 'resourceId' | 'environmentId'> & { resourceLabel?: string }) => string;
}) {
  const { api } = props;
  const [invites, setInvites] = useState<Invitation[] | null>(null);
  const [members, setMembers] = useState<ResourceMember[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);

  const load = () =>
    api.listInvitations().then(
      (r) => {
        setInvites(r.invitations);
        setMembers(r.members ?? []);
        setError(null);
      },
      (err) => setError(errorMessage(err, 'Could not load invitations'))
    );

  useEffect(() => {
    if (props.sharingEnabled && props.isAdmin) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sharingEnabled, props.isAdmin]);

  const intro = (
    <p className="muted">
      Share a folder or environment from its menu in the sidebar (right-click or ⋯). Invitations expire, work once,
      and only for the email they were sent to.
    </p>
  );
  if (!props.sharingEnabled) {
    return (
      <div className="stack-gap">
        <h1 className="section-title">Members & invites</h1>
        <p className="muted">{invitationsUnavailableCopy(props.desktopMode)}</p>
      </div>
    );
  }
  if (!props.isAdmin) {
    return (
      <div className="stack-gap">
        <h1 className="section-title">Members & invites</h1>
        {intro}
        <p className="muted">Admins see every invitation here.</p>
      </div>
    );
  }
  const shown = (invites ?? []).filter((i) => showClosed || i.status === 'pending');
  return (
    <div className="stack-gap">
      <h1 className="section-title">Members & invites</h1>
      {intro}
      <div className="share-section-title">Members</div>
      {invites && members.length === 0 ? <p className="muted">Nobody has accepted an invitation yet.</p> : null}
      <div className="share-list" aria-label="Members">
        {members.map((m) => (
          <div key={`${m.resourceType}:${m.resourceId}:${m.principal}`} className="share-row" data-member={m.principal}>
            <div>
              <div>{m.email ?? m.principal}</div>
              <div className="muted share-row-meta">
                {props.label
                  ? props.label(m)
                  : `${m.resourceType} ${m.resourceLabel ?? m.resourceId}${!m.resourceLabel && m.environmentId && m.resourceType === 'folder' ? ` in ${m.environmentId}` : ''}`}
              </div>
            </div>
            <span className="muted small">{m.role}</span>
            <span />
          </div>
        ))}
      </div>
      <div className="share-section-title">Invitations</div>
      <label className="muted">
        <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show
        accepted, revoked and expired
      </label>
      {error ? <p className="field-error">{error}</p> : null}
      {invites && shown.length === 0 ? <p className="muted">No invitations.</p> : null}
      <div className="share-list" aria-label="Invitations">
        {shown.map((i) => (
          <div key={i.id} className="share-row" data-invitation={i.id}>
            <div>
              <div>{i.email}</div>
              <div className="muted share-row-meta">
                {i.status} · {i.role} on {props.label ? props.label(i) : `${i.resourceType} ${i.resourceLabel ?? i.resourceId}`}
                {i.inviterName ? ` · from ${i.inviterName}` : ''}
              </div>
            </div>
            {i.status === 'pending' ? (
              <>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    api.resendInvitation(i.id).then(
                      (r) => {
                        const t = resendToast(r);
                        props.onToast('ok', t.title, t.description);
                        return load();
                      },
                      (err) => props.onToast('fail', 'Could not resend', errorMessage(err, ''))
                    )
                  }
                >
                  Resend
                </button>
                <button
                  type="button"
                  className="btn sm danger-quiet"
                  aria-label={`Revoke invitation for ${i.email}`}
                  onClick={() =>
                    api.revokeInvitation(i.id).then(
                      () => load(),
                      (err) => props.onToast('fail', 'Could not revoke', errorMessage(err, ''))
                    )
                  }
                >
                  Revoke
                </button>
              </>
            ) : (
              <>
                <span />
                <span />
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const PROVIDER_LABEL: Record<EmailSettings['provider'], string> = {
  log: 'Log only (no email is sent)',
  resend: 'Resend',
  ses: 'Amazon SES',
  disabled: 'Disabled'
};

function EmailSection(props: { sharingEnabled: boolean; desktopMode: boolean; isAdmin: boolean; onToast: Toast; api: SettingsApi }) {
  const [s, setS] = useState<EmailSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!props.isAdmin || !props.sharingEnabled) return;
    props.api.getEmailSettings().then(setS, (err) => setError(errorMessage(err, 'Could not load email settings')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.isAdmin, props.sharingEnabled]);
  return (
    <div className="stack-gap">
      <h1 className="section-title">Email delivery</h1>
      <p className="muted">
        Read-only. Set these with environment variables on the API server (see docs/configuration.md); secrets are
        never shown here.
      </p>
      {!props.sharingEnabled ? (
        <p className="muted">{invitationEmailUnavailableCopy(props.desktopMode)}</p>
      ) : !props.isAdmin ? (
        <p className="muted">Only admins can see email settings.</p>
      ) : error ? (
        <p className="field-error">{error}</p>
      ) : s ? (
        <dl className="settings-kv" data-testid="email-settings">
          <dt>Provider</dt>
          <dd>{PROVIDER_LABEL[s.provider]}</dd>
          <dt>Status</dt>
          <dd>{s.configured ? 'Configured' : 'Missing settings'}</dd>
          <dt>From</dt>
          <dd>{s.from ?? '—'}</dd>
          {s.provider === 'ses' ? (
            <>
              <dt>Region</dt>
              <dd>{s.region ?? '—'}</dd>
              <dt>Configuration set</dt>
              <dd>{s.configurationSet ?? '—'}</dd>
            </>
          ) : null}
          <dt>Invite links point to</dt>
          <dd>{s.publicUrl}</dd>
          <dt>Invitations expire after</dt>
          <dd>{s.inviteTtlHours % 24 === 0 ? `${s.inviteTtlHours / 24} days` : `${s.inviteTtlHours} hours`}</dd>
        </dl>
      ) : (
        <p className="muted">Loading…</p>
      )}
      {s && !s.sendsEmail ? (
        <p className="muted">
          No email goes out with this provider. Invite links are shown to the inviter to send themselves.
        </p>
      ) : null}
    </div>
  );
}
