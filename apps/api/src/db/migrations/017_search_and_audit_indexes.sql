-- mockora:nontransactional
-- Index builds run outside a transaction (CREATE INDEX CONCURRENTLY).
-- Each new index is dropped first so a failed build can be retried.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_updated;
CREATE INDEX CONCURRENTLY idx_route_index_updated ON route_index (updated_at DESC);

DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_path_trgm;
CREATE INDEX CONCURRENTLY idx_route_index_path_trgm ON route_index USING gin (path gin_trgm_ops);

DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_name_trgm;
CREATE INDEX CONCURRENTLY idx_route_index_name_trgm ON route_index USING gin (name gin_trgm_ops);

DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_ws_method_updated;
CREATE INDEX CONCURRENTLY idx_route_index_ws_method_updated
  ON route_index (workspace_id, method, updated_at DESC);

DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_org_updated;
CREATE INDEX CONCURRENTLY idx_route_index_org_updated
  ON route_index (organization_id, updated_at DESC);

DROP INDEX CONCURRENTLY IF EXISTS idx_environments_org;
CREATE INDEX CONCURRENTLY idx_environments_org ON environments (organization_id);

DROP INDEX CONCURRENTLY IF EXISTS idx_cassette_org;
CREATE INDEX CONCURRENTLY idx_cassette_org ON cassette_interactions (organization_id);

DROP INDEX CONCURRENTLY IF EXISTS idx_environments_port;
CREATE UNIQUE INDEX CONCURRENTLY idx_environments_port ON environments (port);

DROP INDEX CONCURRENTLY IF EXISTS idx_invitations_created;
CREATE INDEX CONCURRENTLY idx_invitations_created ON invitations (created_at DESC);

DROP INDEX CONCURRENTLY IF EXISTS idx_invitations_open_ci;
CREATE UNIQUE INDEX CONCURRENTLY idx_invitations_open_ci
  ON invitations (resource_type, resource_id, lower(email))
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

DROP INDEX CONCURRENTLY IF EXISTS idx_resource_members_created;
CREATE INDEX CONCURRENTLY idx_resource_members_created ON resource_members (created_at);

DROP INDEX CONCURRENTLY IF EXISTS idx_api_keys_created;
CREATE INDEX CONCURRENTLY idx_api_keys_created ON api_keys (created_at DESC);

-- Indexes the query planner cannot use for the statements the API actually runs.
DROP INDEX CONCURRENTLY IF EXISTS idx_environments_definition_gin;
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_path;
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_name;
DROP INDEX CONCURRENTLY IF EXISTS idx_route_index_method;
DROP INDEX CONCURRENTLY IF EXISTS idx_environments_workspace;
DROP INDEX CONCURRENTLY IF EXISTS idx_api_keys_prefix;
DROP INDEX CONCURRENTLY IF EXISTS idx_api_keys_org;
DROP INDEX CONCURRENTLY IF EXISTS idx_api_keys_workspace;
DROP INDEX CONCURRENTLY IF EXISTS idx_workspaces_department;
DROP INDEX CONCURRENTLY IF EXISTS idx_invitations_open;
