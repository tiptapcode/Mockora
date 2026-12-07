-- D-3 / A6: optimistic-concurrency version for a workspace's environment order
ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS env_order_version INTEGER NOT NULL DEFAULT 1;
