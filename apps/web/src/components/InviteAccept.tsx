'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { acceptInvitation, ApiError, errorMessage, errorReason, getAuthStatus, setStoredApiKey } from '@/lib/api';
import { clearPendingInvite, isFinalInviteError, readPendingInvite, savePendingInvite, tokenFromHash } from '@/lib/invite-token';
import { invitationsUnavailableCopy } from '@/lib/sharing-copy';
import { ThemeProvider } from './ThemeProvider';

type Phase =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'sign-in'; oidc: boolean }
  | { kind: 'done'; label: string; role: string; path: string; already: boolean }
  | { kind: 'error'; message: string };

const REASON_TEXT: Record<string, string> = {
  invitation_invalid: 'This invitation link is not valid. Ask for a new one.',
  invitation_used: 'This invitation has already been used.',
  invitation_revoked: 'This invitation was revoked.',
  invitation_expired: 'This invitation has expired. Ask for a new one.',
  email_mismatch: 'This invitation was sent to a different email than the one you signed in with. Sign in with the invited email, then open the link again.',
  email_unverified: 'Your sign-in provider has not verified this email address. Verify it there, then open the link again.',
  inviter_inactive: 'The person who invited you no longer has access to share this. Ask for a new invitation.',
  sharing_requires_server_mode: 'Invitations work only on a Mockora server with sign-in.',
  sign_in_required: 'Sign in to accept this invitation.'
};

/** SH-1: accept an invitation. Sign-in required; the token is used once. */
export function InviteAccept() {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  // leftover: opening a second invite link in the same tab (only the hash changes) starts over
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const onHash = () => {
      if (!tokenFromHash(window.location.hash)) return;
      setPhase({ kind: 'loading' });
      setAttempt((n) => n + 1);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const storage = typeof window === 'undefined' ? null : window.sessionStorage;
    // an OIDC round trip may land here with ?session=
    const sp = new URLSearchParams(window.location.search);
    const session = sp.get('session');
    if (session) setStoredApiKey(session);
    const fromHash = tokenFromHash(window.location.hash);
    if (fromHash) savePendingInvite(storage, fromHash);
    // keep the token out of the address bar and history
    if (fromHash || session) window.history.replaceState({}, '', '/invite');
    const token = fromHash ?? readPendingInvite(storage);
    if (!token) {
      setPhase({ kind: 'missing' });
      return;
    }
    let cancelled = false;
    let desktop = false;
    (async () => {
      try {
        const status = await getAuthStatus();
        desktop = Boolean(status.desktopMode);
        if (!status.user) {
          if (!cancelled) setPhase({ kind: 'sign-in', oidc: Boolean(status.oidc?.enabled) });
          return;
        }
        const r = await acceptInvitation(token);
        clearPendingInvite(storage);
        if (!cancelled) {
          setPhase({ kind: 'done', label: r.resource.label, role: r.effectiveRole ?? r.role, path: r.resource.path, already: Boolean(r.already) });
        }
      } catch (err) {
        const reason = errorReason(err);
        if (reason === 'sign_in_required') {
          if (!cancelled) setPhase({ kind: 'sign-in', oidc: true });
          return;
        }
        // U4: a token that can never work is dropped, so later sign-ins
        // don't bounce back to /invite
        if (isFinalInviteError(reason, err instanceof ApiError ? err.status : undefined)) clearPendingInvite(storage);
        if (!cancelled) {
          const message =
            reason === 'sharing_requires_server_mode'
              ? invitationsUnavailableCopy(desktop)
              : (reason && REASON_TEXT[reason]) || errorMessage(err, 'Could not accept the invitation');
          setPhase({ kind: 'error', message });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return (
    <ThemeProvider>
      <main className="panel invite-accept stack-gap" aria-live="polite">
        <div className="brand-mark">Mockora</div>
        {phase.kind === 'loading' ? <p className="muted">Checking your invitation…</p> : null}
        {phase.kind === 'missing' ? (
          <>
            <h1 className="section-title">Invitation link incomplete</h1>
            <p className="muted">Open the full link from your invitation email, or ask for a new one.</p>
          </>
        ) : null}
        {phase.kind === 'sign-in' ? (
          <>
            <h1 className="section-title">Sign in to accept</h1>
            <p className="muted">
              Invitations are accepted by a signed-in person, with the email the invitation was sent to.
            </p>
            {phase.oidc ? (
              <a className="btn primary" href="/api/auth/oidc/login">
                Sign in with SSO
              </a>
            ) : (
              <p className="muted small">Single sign-on is not set up on this server. Ask your admin.</p>
            )}
          </>
        ) : null}
        {phase.kind === 'done' ? (
          <>
            <h1 className="section-title">{phase.already ? 'You already accepted this' : 'Invitation accepted'}</h1>
            <p>
              You have {phase.role} access to <strong>{phase.label}</strong>.
            </p>
            <a className="btn primary" href={phase.path}>
              Open {phase.label}
            </a>
          </>
        ) : null}
        {phase.kind === 'error' ? (
          <>
            <h1 className="section-title">Could not accept the invitation</h1>
            <p className="field-error">{phase.message}</p>
            <Link className="btn" href="/">
              Go to Mockora
            </Link>
          </>
        ) : null}
      </main>
    </ThemeProvider>
  );
}
