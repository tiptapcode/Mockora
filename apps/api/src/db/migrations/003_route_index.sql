-- Denormalized route index for cross-workspace search / inspection

CREATE TABLE IF NOT EXISTS route_index (
  route_id UUID NOT NULL,
  environment_id UUID NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  response_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (environment_id, route_id)
);

CREATE INDEX IF NOT EXISTS idx_route_index_workspace ON route_index(workspace_id);
CREATE INDEX IF NOT EXISTS idx_route_index_path ON route_index(path);
CREATE INDEX IF NOT EXISTS idx_route_index_method ON route_index(method);
CREATE INDEX IF NOT EXISTS idx_route_index_name ON route_index(name);
