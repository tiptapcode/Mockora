const SIGN_IN =
  'Set MOCKORA_AUTH_REQUIRED=true or configure OIDC SSO (MOCKORA_OIDC_*); invitees accept with a verified email. See docs/configuration.md.';

/** Members & invites, and the Share dialog, when sharing is off. */
export function invitationsUnavailableCopy(desktop: boolean) {
  if (desktop) return "Desktop is single-user, so invitations aren't available.";
  return `Invitations need sign-in. ${SIGN_IN}`;
}

export function invitationEmailUnavailableCopy(desktop: boolean) {
  if (desktop) return "Desktop is single-user, so invitation email isn't used.";
  return `Invitation email is used only when sign-in is on. ${SIGN_IN}`;
}

export function tokensUnavailableCopy(desktop: boolean) {
  if (desktop) {
    return 'Mockora desktop needs no personal API token: the MCP server reads the local token file.';
  }
  return `Personal API tokens need sign-in. ${SIGN_IN}`;
}
