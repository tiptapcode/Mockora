-- Environment display order within a workspace

ALTER TABLE environments
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

-- Backfill by creation time within each workspace
WITH ranked AS (
  SELECT
    id,
    (ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY created_at ASC, name ASC) - 1)::INTEGER AS ord
  FROM environments
)
UPDATE environments e
SET sort_order = ranked.ord
FROM ranked
WHERE e.id = ranked.id;

CREATE INDEX IF NOT EXISTS idx_environments_workspace_sort
  ON environments (workspace_id, sort_order);
