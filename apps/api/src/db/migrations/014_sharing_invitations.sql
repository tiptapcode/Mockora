-- SH-1: email invitations to a workspace, environment or folder. Only the
-- SHA-256 of the single-use token is stored, never the token itself.
CREATE TABLE IF NOT EXISTS invitations (
  id UUID PRIMARY KEY,
  organization_id TEXT,
  workspace_id TEXT,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('workspace', 'environment', 'folder')),
  resource_id TEXT NOT NULL,
  environment_id TEXT,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  token_hash TEXT NOT NULL UNIQUE,
  bind_email BOOLEAN NOT NULL DEFAULT true,
  invited_by TEXT NOT NULL,
  inviter_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  accepted_by TEXT,
  revoked_at TIMESTAMPTZ,
  sent_count INT NOT NULL DEFAULT 0
);
-- one open invitation per (resource, email): creating it again is idempotent
CREATE UNIQUE INDEX IF NOT EXISTS idx_invitations_open
  ON invitations (resource_type, resource_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_invitations_resource ON invitations (resource_type, resource_id);

-- SH-2: who has been given access to a resource, and at which role
CREATE TABLE IF NOT EXISTS resource_members (
  resource_type TEXT NOT NULL CHECK (resource_type IN ('workspace', 'environment', 'folder')),
  resource_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  email TEXT,
  environment_id TEXT,
  workspace_id TEXT,
  organization_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  added_by TEXT,
  invitation_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (resource_type, resource_id, principal)
);
CREATE INDEX IF NOT EXISTS idx_resource_members_principal ON resource_members (principal);
CREATE INDEX IF NOT EXISTS idx_resource_members_env ON resource_members (environment_id);
