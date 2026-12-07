-- MCP N5: a role set by an admin is the source of truth; a login claim only
-- seeds the row and never overrides it.
ALTER TABLE principal_roles ADD COLUMN IF NOT EXISTS admin_set BOOLEAN NOT NULL DEFAULT false;
-- MCP N6: disabling a principal revokes the sessions issued before it.
ALTER TABLE principal_roles ADD COLUMN IF NOT EXISTS sessions_revoked_at TIMESTAMPTZ;
