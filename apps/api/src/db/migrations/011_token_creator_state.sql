-- MCP D3 / H1: a disabled creator's tokens stop working; role changes made
-- through the admin API are recorded so a role drop narrows token scopes.
ALTER TABLE principal_roles ADD COLUMN IF NOT EXISTS disabled BOOLEAN NOT NULL DEFAULT false;
