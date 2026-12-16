-- Reverse of 016. Run after 017's reverse. Not applied by the API.
-- This drops partitions, policies, and the organization columns added in 016.
-- Restore a dump if the database already holds data you need.

DROP POLICY IF EXISTS mockora_org_isolation ON organizations;
DROP POLICY IF EXISTS mockora_org_isolation ON workspaces;
DROP POLICY IF EXISTS mockora_org_isolation ON environments;
DROP POLICY IF EXISTS mockora_org_isolation ON route_index;
DROP POLICY IF EXISTS mockora_org_isolation ON cassette_interactions;
DROP POLICY IF EXISTS mockora_org_isolation ON invitations;
DROP POLICY IF EXISTS mockora_org_isolation ON resource_members;
DROP POLICY IF EXISTS mockora_org_isolation ON api_keys;

ALTER TABLE organizations DISABLE ROW LEVEL SECURITY;
ALTER TABLE workspaces DISABLE ROW LEVEL SECURITY;
ALTER TABLE environments DISABLE ROW LEVEL SECURITY;
ALTER TABLE route_index DISABLE ROW LEVEL SECURITY;
ALTER TABLE cassette_interactions DISABLE ROW LEVEL SECURITY;
ALTER TABLE invitations DISABLE ROW LEVEL SECURITY;
ALTER TABLE resource_members DISABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys DISABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS environments_set_organization ON environments;
DROP TRIGGER IF EXISTS route_index_set_organization ON route_index;
DROP TRIGGER IF EXISTS cassette_set_organization ON cassette_interactions;
DROP FUNCTION IF EXISTS mockora_set_organization_id();
DROP FUNCTION IF EXISTS mockora_ensure_audit_month(timestamptz);
DROP FUNCTION IF EXISTS mockora_prune_audit(integer);

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'api_keys', 'invitations', 'environment_tokens', 'environment_fences',
    'instance_secrets', 'principal_roles', 'resource_members',
    'organizations', 'workspaces', 'environments', 'route_index'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', tbl || '_set_updated_at', tbl);
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS mockora_set_updated_at();

ALTER TABLE mcp_audit RENAME TO mcp_audit_part;
CREATE TABLE mcp_audit (
  id UUID PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  token_id TEXT,
  token_name TEXT,
  actor TEXT,
  tool TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  environment_id TEXT,
  status INT NOT NULL,
  result TEXT NOT NULL
);
INSERT INTO mcp_audit (id, at, token_id, token_name, actor, tool, method, path, environment_id, status, result)
SELECT id, at, token_id, token_name, actor, tool, method, path, environment_id::text, status, result
FROM mcp_audit_part;
DROP TABLE mcp_audit_part;
CREATE INDEX idx_mcp_audit_at ON mcp_audit (at DESC);

ALTER TABLE cassette_interactions DROP CONSTRAINT IF EXISTS cassette_interactions_pkey;
ALTER TABLE cassette_interactions ADD CONSTRAINT cassette_interactions_environment_id_sequence_key UNIQUE (environment_id, sequence);

ALTER TABLE cassette_interactions DROP CONSTRAINT IF EXISTS cassette_interactions_organization_id_fkey;
ALTER TABLE route_index DROP CONSTRAINT IF EXISTS route_index_organization_id_fkey;
ALTER TABLE environments DROP CONSTRAINT IF EXISTS environments_organization_id_fkey;
ALTER TABLE cassette_interactions DROP COLUMN IF EXISTS organization_id;
ALTER TABLE route_index DROP COLUMN IF EXISTS organization_id;
ALTER TABLE environments DROP COLUMN IF EXISTS organization_id;

ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_invitation_id_fkey;
ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_environment_id_fkey;
ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_workspace_id_fkey;
ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_organization_id_fkey;
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_environment_id_fkey;
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_workspace_id_fkey;
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_organization_id_fkey;

ALTER TABLE invitations
  ALTER COLUMN organization_id TYPE text USING organization_id::text,
  ALTER COLUMN workspace_id TYPE text USING workspace_id::text,
  ALTER COLUMN environment_id TYPE text USING environment_id::text;
ALTER TABLE resource_members
  ALTER COLUMN organization_id TYPE text USING organization_id::text,
  ALTER COLUMN workspace_id TYPE text USING workspace_id::text,
  ALTER COLUMN environment_id TYPE text USING environment_id::text;

ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_organization_id_fkey;
ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_workspace_id_fkey;
ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL;
ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL;

ALTER TABLE api_keys DROP COLUMN IF EXISTS updated_at;
ALTER TABLE invitations DROP COLUMN IF EXISTS updated_at;
ALTER TABLE environment_tokens DROP COLUMN IF EXISTS updated_at;
ALTER TABLE environment_fences DROP COLUMN IF EXISTS created_at;
ALTER TABLE principal_roles DROP COLUMN IF EXISTS created_at;
ALTER TABLE instance_secrets DROP COLUMN IF EXISTS updated_at;
ALTER TABLE route_index DROP COLUMN IF EXISTS created_at;
