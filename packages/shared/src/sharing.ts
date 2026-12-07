/**
 * SH-1 / SH-2: sharing and invitations (server mode). Shapes shared by the
 * API and Studio. A link never grants access on its own; an invitation is
 * accepted by a signed-in person and becomes a member row.
 */
export type ShareResourceType = 'workspace' | 'environment' | 'folder';
export type ShareRole = 'viewer' | 'editor';
export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export const SHARE_ROLES: readonly ShareRole[] = ['viewer', 'editor'];
export const SHARE_RESOURCE_TYPES: readonly ShareResourceType[] = ['workspace', 'environment', 'folder'];
/** Most addresses one invite request may carry. */
export const INVITE_MAX_EMAILS = 20;

export interface ShareResource {
  type: ShareResourceType;
  /** Workspace, environment or folder id. */
  id: string;
  /** For a folder: the environment it lives in. */
  environmentId?: string | null;
}

export interface Invitation {
  id: string;
  organizationId: string | null;
  workspaceId: string | null;
  resourceType: ShareResourceType;
  resourceId: string;
  environmentId: string | null;
  email: string;
  role: ShareRole;
  invitedBy: string;
  inviterName: string | null;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedBy: string | null;
  revokedAt: string | null;
  sentCount: number;
  status: InvitationStatus;
  /** Name of what was shared ("Payments API", "Cards in Payments API", "Core"); only on the admin list. */
  resourceLabel?: string;
}

export interface ResourceMember {
  resourceType: ShareResourceType;
  resourceId: string;
  principal: string;
  email: string | null;
  environmentId: string | null;
  workspaceId: string | null;
  organizationId: string | null;
  role: ShareRole;
  addedBy: string | null;
  createdAt: string;
  /** Name of what was shared; only on the admin list. */
  resourceLabel?: string;
}

export type EmailDeliveryStatus = 'sent' | 'logged' | 'disabled' | 'failed';

export interface InvitationDelivery {
  status: EmailDeliveryStatus;
  provider: string;
  /** Safe, scrubbed provider message when status is failed. */
  error?: string;
}

export interface InviteResult {
  invitation: Invitation;
  /** false when an open invitation already existed (nothing was re-sent). */
  created: boolean;
  delivery: InvitationDelivery | null;
  /**
   * The accept link, returned only to the inviter and only when no email
   * went out (provider log or disabled, or the send failed).
   */
  link?: string;
}

export function invitationStatus(i: Pick<Invitation, 'acceptedAt' | 'revokedAt' | 'expiresAt'>, now = Date.now()): InvitationStatus {
  if (i.acceptedAt) return 'accepted';
  if (i.revokedAt) return 'revoked';
  return Date.parse(i.expiresAt) <= now ? 'expired' : 'pending';
}

/** Lower-cased, trimmed; null when it is not a plausible single address. */
/** Bidi controls, zero-width and other invisible characters never belong in an address. */
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

/**
 * M1: canonical email for binding an invitation. Compatibility and
 * look-alike forms that change under NFKC (e.g. the Kelvin sign for K) are
 * rejected rather than folded, and only ASCII letters are lower-cased, so
 * two different addresses can never compare equal.
 */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (t.length < 3 || t.length > 254) return null;
  if (INVISIBLE.test(t) || t.normalize('NFKC') !== t) return null;
  const e = t.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (!/^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/.test(e)) return null;
  return e;
}
