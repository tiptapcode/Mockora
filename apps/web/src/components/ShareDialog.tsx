'use client';

import { INVITE_MAX_EMAILS, normalizeEmail, type InviteResult, type ShareRole } from '@mockora/shared';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  createInvitations,
  errorMessage,
  getShares,
  removeMember,
  resendInvitation,
  revokeInvitation,
  setMemberRole,
  type ShareState,
  type ShareTarget
} from '@/lib/api';
import { InfoTip } from './ui/InfoTip';
import { Select } from './ui/Select';
import { invitationsUnavailableCopy } from '@/lib/sharing-copy';

/** The calls the dialog makes (tests pass fakes). */
export type ShareApi = {
  get: typeof getShares;
  invite: typeof createInvitations;
  revoke: typeof revokeInvitation;
  resend: typeof resendInvitation;
  setRole: typeof setMemberRole;
  remove: typeof removeMember;
  copy: (text: string) => Promise<void>;
};

const DEFAULT_API: ShareApi = {
  get: getShares,
  invite: createInvitations,
  revoke: revokeInvitation,
  resend: resendInvitation,
  setRole: setMemberRole,
  remove: removeMember,
  copy: (text) => navigator.clipboard.writeText(text)
};

const TYPE_LABEL: Record<ShareTarget['type'], string> = {
  workspace: 'workspace',
  environment: 'environment',
  folder: 'folder'
};

/** Split "a@x.io, b@y.io; c@z.io" into normalized, unique addresses. */
export function parseEmails(raw: string): { emails: string[]; invalid: string[] } {
  const emails: string[] = [];
  const invalid: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    if (!part) continue;
    const n = normalizeEmail(part);
    if (!n) invalid.push(part);
    else if (!emails.includes(n)) emails.push(n);
  }
  return { emails, invalid };
}

/** U10: shown when the server only logs invite emails. */
export const LOG_ONLY_NOTE = 'Email delivery is set to log only; copy the link below to share it.';

/** U10: the toast after Resend. */
type ResultRow = InviteResult & { resent?: boolean };

export function resendToast(r: InviteResult): { title: string; description?: string } {
  if (r.delivery?.status === 'sent') return { title: 'New link sent', description: `Emailed to ${r.invitation.email}` };
  return { title: 'New link ready', description: deliveryNote(r) };
}

export function deliveryNote(r: ResultRow) {
  // leftover: a Resend answers created:false, but it did send a new link
  if (r.resent) {
    const d = r.delivery;
    if (d?.status === 'sent') return 'new link emailed';
    if (d?.status === 'failed') return `new link ready; email failed${d.error ? `: ${d.error}` : ''}`;
    if (d?.status === 'disabled') return 'new link ready; email is turned off';
    return `new link ready. ${LOG_ONLY_NOTE}`;
  }
  if (!r.created) return 'already invited (nothing re-sent; use Resend for a new link)';
  const d = r.delivery;
  if (!d) return 'invited';
  if (d.status === 'sent') return 'email sent';
  if (d.status === 'failed') return `email failed${d.error ? `: ${d.error}` : ''}`;
  if (d.status === 'disabled') return 'email is turned off';
  return LOG_ONLY_NOTE;
}

/**
 * SH-5: share a folder, environment or workspace. Invite by email with a
 * viewer/editor role, copy a link (it opens only for people who can sign in
 * here), and manage who has access.
 */
export function ShareDialog(props: {
  target: ShareTarget;
  label: string;
  /** The canonical Studio link for Copy link. */
  link: string;
  /** Server mode with sign-in; otherwise invitations are off. */
  sharingEnabled: boolean;
  /** When true, the off-state copy talks about the desktop app. */
  desktopMode?: boolean;
  onClose: () => void;
  onToast: (kind: 'ok' | 'fail', title: string, description?: string) => void;
  api?: ShareApi;
}) {
  const api = props.api ?? DEFAULT_API;
  const titleId = useId();
  const emailRef = useRef<HTMLInputElement | null>(null);
  const [state, setState] = useState<ShareState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [emailsRaw, setEmailsRaw] = useState('');
  const [role, setRole] = useState<ShareRole>('viewer');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ResultRow[]>([]);
  const { target, onClose, sharingEnabled } = props;
  const parsed = parseEmails(emailsRaw);

  const reload = useCallback(async () => {
    if (!sharingEnabled) return;
    try {
      setState(await api.get(target));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err, 'Could not load who has access'));
    }
    // api is stable per mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharingEnabled, target.type, target.id, target.environmentId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // the parent re-renders often (live logs): keep focus and the listener stable
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    emailRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const fail = (title: string) => (err: unknown) => props.onToast('fail', title, errorMessage(err, ''));

  const copy = (text: string, what: string) =>
    api.copy(text).then(
      () => props.onToast('ok', `${what} copied`),
      () => props.onToast('fail', `Could not copy the ${what.toLowerCase()}`)
    );

  async function invite() {
    if (!parsed.emails.length || parsed.invalid.length) return;
    setBusy(true);
    try {
      const { invitations } = await api.invite(target, parsed.emails, role);
      setResults(invitations);
      setEmailsRaw('');
      const sent = invitations.filter((r) => r.delivery?.status === 'sent').length;
      props.onToast(
        'ok',
        invitations.length === 1 ? 'Invitation created' : `${invitations.length} invitations created`,
        sent ? `${sent} email${sent === 1 ? '' : 's'} sent` : undefined
      );
      await reload();
    } catch (err) {
      fail('Could not invite')(err);
    } finally {
      setBusy(false);
    }
  }

  const canInvite = sharingEnabled && (state?.canInvite ?? false);
  const canManage = state?.canManage ?? false;
  const roleOptions: ShareRole[] = state?.role === 'viewer' ? ['viewer'] : ['viewer', 'editor'];

  return (
    <div className="confirm-root" role="presentation">
      <button type="button" className="confirm-backdrop" aria-label="Close share dialog" onClick={onClose} />
      <div className="confirm-dialog share-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} className="confirm-title">
          Share “{props.label}”
        </h2>
        <p className="muted small">
          Sharing this {TYPE_LABEL[target.type]}.
          {target.type === 'folder' ? (
            <>
              {' '}
              <InfoTip label="Folder sharing">
                Folders are stored inside their environment, so editor access to a folder lets the person edit the
                routes of the whole environment (not delete it or wipe its logs).
              </InfoTip>
            </>
          ) : null}
        </p>

        {sharingEnabled ? (
          <>
            <div className="share-invite-row">
              <input
                ref={emailRef}
                aria-label="Emails to invite"
                placeholder="Emails, separated by commas"
                value={emailsRaw}
                disabled={!canInvite || busy}
                onChange={(e) => setEmailsRaw(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void invite();
                  }
                }}
              />
              <Select
                aria-label="Role"
                value={role}
                disabled={!canInvite || busy}
                onChange={(e) => setRole(e.target.value as ShareRole)}
              >
                {roleOptions.map((r) => (
                  <option key={r} value={r}>
                    {r === 'viewer' ? 'Viewer' : 'Editor'}
                  </option>
                ))}
              </Select>
              <button
                type="button"
                className="btn primary"
                disabled={!canInvite || busy || !parsed.emails.length || parsed.invalid.length > 0 || parsed.emails.length > INVITE_MAX_EMAILS}
                onClick={() => void invite()}
              >
                Invite
              </button>
            </div>
            {parsed.invalid.length ? (
              <p className="field-error small" role="alert">
                Not a valid email: {parsed.invalid.join(', ')}
              </p>
            ) : parsed.emails.length > INVITE_MAX_EMAILS ? (
              <p className="field-error small" role="alert">
                Invite at most {INVITE_MAX_EMAILS} people at a time.
              </p>
            ) : null}
            {state && !state.canInvite ? (
              <p className="muted small">Viewers can copy the link; editors and admins can invite people.</p>
            ) : null}
            {loadError ? (
              <p className="field-error small" role="alert">
                {loadError}
              </p>
            ) : null}
          </>
        ) : (
          <p className="muted small" data-testid="share-disabled">
            {invitationsUnavailableCopy(Boolean(props.desktopMode))}
            {props.desktopMode
              ? ` Copy link still opens this ${TYPE_LABEL[target.type]} on this machine.`
              : ` Copy link still opens this ${TYPE_LABEL[target.type]}.`}
          </p>
        )}

        {results.length ? (
          <div className="share-list share-results" aria-label="Invitation results">
            {results.map((r) => (
              <div key={r.invitation.id} className="share-row">
                <div>
                  <div>{r.invitation.email}</div>
                  <div className="muted share-row-meta">{deliveryNote(r)}</div>
                </div>
                <span className="muted small">{r.invitation.role}</span>
                {r.link ? (
                  <button type="button" className="btn sm" onClick={() => void copy(r.link!, 'Invite link')}>
                    Copy invite link
                  </button>
                ) : (
                  <span />
                )}
              </div>
            ))}
            {results.some((r) => r.link) ? (
              <p className="muted small">
                No email went out for these, so send the invite link yourself. It works once, for that email only.
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="share-section-title">Link</div>
        <div className="share-link-box">
          <code title={props.link}>{props.link}</code>
          <button type="button" className="btn" onClick={() => void copy(props.link, 'Link')}>
            Copy link
          </button>
        </div>
        {sharingEnabled ? (
          <p className="muted small">Only people who can sign in to this Mockora can open it. A link never grants access.</p>
        ) : null}

        {sharingEnabled && state ? (
          <>
            <div className="share-section-title">Manage access</div>
            <div className="share-list" aria-label="People with access">
              {state.members.length === 0 && state.invitations.length === 0 ? (
                <p className="muted small">Nobody has been invited to this {TYPE_LABEL[target.type]} yet.</p>
              ) : null}
              {state.members.map((m) => (
                <div key={m.principal} className="share-row" data-member={m.principal}>
                  <div>{m.email ?? m.principal}</div>
                  {canManage ? (
                    <Select
                      aria-label={`Role for ${m.email ?? m.principal}`}
                      value={m.role}
                      onChange={(e) => {
                        api
                          .setRole(target, m.principal, e.target.value as ShareRole)
                          .then(() => reload(), fail('Could not change the role'));
                      }}
                    >
                      <option value="viewer">Viewer</option>
                      <option value="editor">Editor</option>
                    </Select>
                  ) : (
                    <span className="muted small">{m.role}</span>
                  )}
                  {canManage ? (
                    <button
                      type="button"
                      className="btn sm danger-quiet"
                      aria-label={`Remove ${m.email ?? m.principal}`}
                      onClick={() => {
                        api.remove(target, m.principal).then(() => reload(), fail('Could not remove access'));
                      }}
                    >
                      Remove
                    </button>
                  ) : (
                    <span />
                  )}
                </div>
              ))}
              {state.invitations.map((i) => (
                <div key={i.id} className="share-row" data-invitation={i.id}>
                  <div>
                    <div>{i.email}</div>
                    <div className="muted share-row-meta">
                      pending · {i.role} · expires {new Date(i.expiresAt).toLocaleDateString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      api.resend(i.id).then((r) => {
                        setResults([{ ...r, resent: true }]);
                        const t = resendToast(r);
                        props.onToast('ok', t.title, t.description);
                        return reload();
                      }, fail('Could not resend'));
                    }}
                  >
                    Resend
                  </button>
                  <button
                    type="button"
                    className="btn sm danger-quiet"
                    aria-label={`Revoke invitation for ${i.email}`}
                    onClick={() => {
                      api.revoke(i.id).then(() => reload(), fail('Could not revoke'));
                    }}
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          </>
        ) : null}

        <div className="confirm-actions">
          <button type="button" className="btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
