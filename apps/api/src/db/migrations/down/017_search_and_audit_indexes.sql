-- Reverse of 017. Run before 016's reverse. Not applied by the API.
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_updated;
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_path_trgm;
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_name_trgm;
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_ws_method_updated;
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_org_updated;
DROP INDEX CONCURRENTLY IF EXISTS idx_environments_org;
DROP INDEX CONCURRENTLY IF EXISTS idx_cassette_org;
DROP INDEX CONCURRENTLY IF EXISTS idx_environments_port;
DROP INDEX CONCURRENTLY IF EXISTS idx_invitations_created;
DROP INDEX CONCURRENTLY IF EXISTS idx_invitations_open_ci;
DROP INDEX CONCURRENTLY IF EXISTS idx_resource_members_created;
DROP INDEX CONCURRENTLY IF EXISTS idx_api_keys_created;

CREATE INDEX IF NOT EXISTS idx_environments_definition_gin ON environments USING gin (definition);
CREATE INDEX IF NOT EXISTS idx_route_index_path ON route_index (path);
CREATE INDEX IF NOT EXISTS idx_route_index_name ON route_index (name);
CREATE INDEX IF NOT EXISTS idx_route_index_method ON route_index (method);
CREATE INDEX IF NOT EXISTS idx_environments_workspace ON environments (workspace_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys (key_prefix);
CREATE INDEX IF NOT EXISTS idx_api_keys_org ON api_keys (organization_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_workspace ON api_keys (workspace_id);
CREATE INDEX IF NOT EXISTS idx_workspaces_department ON workspaces (department);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invitations_open
  ON invitations (resource_type, resource_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
