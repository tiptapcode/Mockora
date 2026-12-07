-- RECORD/REPLAY cassettes (decision A1): one row per recorded interaction.
-- Sequences are assigned on request arrival: unique and ordered per environment, gaps allowed.
CREATE TABLE IF NOT EXISTS cassette_interactions (
  environment_id UUID NOT NULL REFERENCES environments (id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  document JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (environment_id, sequence)
);
