-- MCP spec M3 / S-5: personal API tokens (scopes, expiry, creator) share the
-- api_keys table; legacy keys keep kind 'api-key' with no scopes.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'api-key';
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scopes TEXT[];
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS created_by TEXT;
CREATE INDEX IF NOT EXISTS idx_api_keys_created_by ON api_keys(created_by);

-- M-T9: last role seen per principal, so a token is capped when its creator's role drops
CREATE TABLE IF NOT EXISTS principal_roles (
  principal TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- S-5: every write made with a scoped token (MCP)
CREATE TABLE IF NOT EXISTS mcp_audit (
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
CREATE INDEX IF NOT EXISTS idx_mcp_audit_at ON mcp_audit(at DESC);
