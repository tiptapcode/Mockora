-- A2 / E4: highest fencing token seen per environment. A new lease owner
-- advances it before serving; writes carrying a smaller token are rejected.
CREATE TABLE IF NOT EXISTS environment_fences (
  environment_id UUID PRIMARY KEY REFERENCES environments(id) ON DELETE CASCADE,
  token BIGINT NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- H-7: deployment secrets generated on first use (the cassette body-hash
-- master key when MOCKORA_CASSETTE_HASH_KEY is not set). Per-org keys are
-- derived from it with HKDF, never stored.
CREATE TABLE IF NOT EXISTS instance_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
