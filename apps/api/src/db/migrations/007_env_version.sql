-- A6: optimistic-concurrency version per environment (sent as ETag; PUT needs If-Match)
ALTER TABLE environments
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
