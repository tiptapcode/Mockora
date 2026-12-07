import type { AuthRole } from '@mockora/shared';

/**
 * U3: the role the Studio acts with in one environment. The server reports it
 * per environment (shares included) on the environment list; older servers
 * don't, and then the signed-in role applies. No role at all means auth is
 * off (desktop), where everything is editable.
 */
export function envAccess(
  roles: Record<string, AuthRole | null> | undefined,
  envId: string | null,
  authRole: AuthRole | null
): { role: AuthRole | null; canEdit: boolean } {
  const reported = envId && roles && envId in roles ? roles[envId] : undefined;
  const role = reported === undefined ? authRole : reported;
  return { role, canEdit: role === null ? reported === undefined : role !== 'viewer' };
}

/** U3: the line shown above an environment you can only read. */
export const VIEW_ONLY_NOTE = 'You have view access to this environment, so editing is turned off.';
