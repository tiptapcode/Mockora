-- A4: per-environment access tokens for RECORD/REPLAY (stored hashed)
CREATE TABLE IF NOT EXISTS environment_tokens (
  environment_id UUID PRIMARY KEY REFERENCES environments (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A4: workspace egress allow-list (empty denies in server mode)
ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS egress_allow_list JSONB NOT NULL DEFAULT '[]'::jsonb;
