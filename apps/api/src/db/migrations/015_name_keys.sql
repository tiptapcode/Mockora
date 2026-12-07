-- Organization and workspace names are unique after Unicode compatibility
-- normalization (NFKC), case folding, trimming and collapsed whitespace. The
-- application computes name_key; rows that predate this column are filled in
-- at startup (a legacy duplicate keeps a NULL key and a warning, so nothing
-- fails to boot). Look-alike characters from other scripts are out of scope.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS name_key TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS name_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS organizations_name_key_idx ON organizations (name_key) WHERE name_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS workspaces_org_name_key_idx ON workspaces (organization_id, name_key) WHERE name_key IS NOT NULL;
