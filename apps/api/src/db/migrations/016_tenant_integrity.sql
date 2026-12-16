-- Tenant columns, foreign keys, audit partitioning, cassette primary key,
-- missing timestamps, and row-level security policies.
-- The API role owns these tables and bypasses RLS. A non-owner role sees
-- only the organization in mockora.organization_id.
-- 001-015 stay forward-only. This file reverses from migrations/down/016_tenant_integrity.sql.

SET LOCAL TIME ZONE 'UTC';

-- ---- organization on the tables that hang off a workspace ----
ALTER TABLE environments ADD COLUMN IF NOT EXISTS organization_id UUID;
UPDATE environments e
SET organization_id = w.organization_id
FROM workspaces w
WHERE e.workspace_id = w.id AND e.organization_id IS NULL;
ALTER TABLE environments ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE environments
  DROP CONSTRAINT IF EXISTS environments_organization_id_fkey;
ALTER TABLE environments
  ADD CONSTRAINT environments_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE;

ALTER TABLE route_index ADD COLUMN IF NOT EXISTS organization_id UUID;
UPDATE route_index r
SET organization_id = e.organization_id
FROM environments e
WHERE r.environment_id = e.id AND r.organization_id IS NULL;
ALTER TABLE route_index ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE route_index
  DROP CONSTRAINT IF EXISTS route_index_organization_id_fkey;
ALTER TABLE route_index
  ADD CONSTRAINT route_index_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE;

ALTER TABLE cassette_interactions ADD COLUMN IF NOT EXISTS organization_id UUID;
UPDATE cassette_interactions c
SET organization_id = e.organization_id
FROM environments e
WHERE c.environment_id = e.id AND c.organization_id IS NULL;
ALTER TABLE cassette_interactions ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE cassette_interactions
  DROP CONSTRAINT IF EXISTS cassette_interactions_organization_id_fkey;
ALTER TABLE cassette_interactions
  ADD CONSTRAINT cassette_interactions_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION mockora_set_organization_id() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.organization_id IS NULL THEN
    IF TG_TABLE_NAME = 'environments' THEN
      SELECT organization_id INTO NEW.organization_id FROM workspaces WHERE id = NEW.workspace_id;
    ELSE
      SELECT organization_id INTO NEW.organization_id FROM environments WHERE id = NEW.environment_id;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS environments_set_organization ON environments;
CREATE TRIGGER environments_set_organization
  BEFORE INSERT ON environments
  FOR EACH ROW EXECUTE FUNCTION mockora_set_organization_id();
DROP TRIGGER IF EXISTS route_index_set_organization ON route_index;
CREATE TRIGGER route_index_set_organization
  BEFORE INSERT ON route_index
  FOR EACH ROW EXECUTE FUNCTION mockora_set_organization_id();
DROP TRIGGER IF EXISTS cassette_set_organization ON cassette_interactions;
CREATE TRIGGER cassette_set_organization
  BEFORE INSERT ON cassette_interactions
  FOR EACH ROW EXECUTE FUNCTION mockora_set_organization_id();

-- Cassette rows were uniquely keyed but had no primary key, so a logical
-- replica cannot identify a delete. The new primary key replaces that unique constraint.
ALTER TABLE cassette_interactions
  ADD CONSTRAINT cassette_interactions_pkey PRIMARY KEY (environment_id, sequence);
ALTER TABLE cassette_interactions
  DROP CONSTRAINT IF EXISTS cassette_interactions_environment_id_sequence_key;

-- ---- sharing ids that are organizations, workspaces, or environments ----
CREATE OR REPLACE FUNCTION mockora_uuid_or_null(t text) RETURNS uuid
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF t IS NULL OR btrim(t) = '' THEN RETURN NULL; END IF;
  RETURN t::uuid;
EXCEPTION WHEN invalid_text_representation THEN
  RETURN NULL;
END $$;

ALTER TABLE invitations
  ALTER COLUMN organization_id TYPE uuid USING mockora_uuid_or_null(organization_id),
  ALTER COLUMN workspace_id TYPE uuid USING mockora_uuid_or_null(workspace_id),
  ALTER COLUMN environment_id TYPE uuid USING mockora_uuid_or_null(environment_id);
ALTER TABLE resource_members
  ALTER COLUMN organization_id TYPE uuid USING mockora_uuid_or_null(organization_id),
  ALTER COLUMN workspace_id TYPE uuid USING mockora_uuid_or_null(workspace_id),
  ALTER COLUMN environment_id TYPE uuid USING mockora_uuid_or_null(environment_id);

ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_organization_id_fkey;
ALTER TABLE invitations
  ADD CONSTRAINT invitations_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_workspace_id_fkey;
ALTER TABLE invitations
  ADD CONSTRAINT invitations_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_environment_id_fkey;
ALTER TABLE invitations
  ADD CONSTRAINT invitations_environment_id_fkey
  FOREIGN KEY (environment_id) REFERENCES environments(id) ON DELETE CASCADE;

ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_organization_id_fkey;
ALTER TABLE resource_members
  ADD CONSTRAINT resource_members_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_workspace_id_fkey;
ALTER TABLE resource_members
  ADD CONSTRAINT resource_members_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_environment_id_fkey;
ALTER TABLE resource_members
  ADD CONSTRAINT resource_members_environment_id_fkey
  FOREIGN KEY (environment_id) REFERENCES environments(id) ON DELETE CASCADE;

UPDATE resource_members m
SET invitation_id = NULL
WHERE invitation_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM invitations i WHERE i.id = m.invitation_id);
ALTER TABLE resource_members DROP CONSTRAINT IF EXISTS resource_members_invitation_id_fkey;
ALTER TABLE resource_members
  ADD CONSTRAINT resource_members_invitation_id_fkey
  FOREIGN KEY (invitation_id) REFERENCES invitations(id) ON DELETE SET NULL;

-- Deleting a tenant removes its keys. SET NULL left them unscoped.
DO $$
DECLARE cname text;
BEGIN
  FOR cname IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'api_keys'::regclass AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE '%REFERENCES organizations%'
  LOOP
    EXECUTE format('ALTER TABLE api_keys DROP CONSTRAINT %I', cname);
  END LOOP;
  FOR cname IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'api_keys'::regclass AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE '%REFERENCES workspaces%'
  LOOP
    EXECUTE format('ALTER TABLE api_keys DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;
ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_organization_id_fkey
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;

-- ---- audit: uuid environment id, then range partitions by month ----
ALTER TABLE mcp_audit RENAME TO mcp_audit_legacy;
ALTER TABLE mcp_audit_legacy RENAME CONSTRAINT mcp_audit_pkey TO mcp_audit_legacy_pkey;
ALTER INDEX IF EXISTS idx_mcp_audit_at RENAME TO idx_mcp_audit_at_legacy;

CREATE TABLE mcp_audit (
  id UUID NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  token_id TEXT,
  token_name TEXT,
  actor TEXT,
  tool TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  environment_id UUID,
  status INT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (at, id)
) PARTITION BY RANGE (at);

CREATE TABLE mcp_audit_p_hist PARTITION OF mcp_audit
  FOR VALUES FROM ('-infinity') TO ('2024-01-01+00');

DO $$
DECLARE
  m timestamptz := timestamptz '2024-01-01+00';
BEGIN
  WHILE m < timestamptz '2029-01-01+00' LOOP
    EXECUTE format(
      'CREATE TABLE %I PARTITION OF mcp_audit FOR VALUES FROM (%L) TO (%L)',
      'mcp_audit_p_' || to_char(m AT TIME ZONE 'UTC', 'YYYY_MM'),
      m,
      m + interval '1 month'
    );
    m := m + interval '1 month';
  END LOOP;
END $$;

INSERT INTO mcp_audit (
  id, at, token_id, token_name, actor, tool, method, path, environment_id, status, result
)
SELECT
  id, at, token_id, token_name, actor, tool, method, path,
  mockora_uuid_or_null(environment_id), status, result
FROM mcp_audit_legacy;
DROP TABLE mcp_audit_legacy;

CREATE INDEX idx_mcp_audit_at ON mcp_audit (at DESC);
-- A non-blocking build is not allowed on a partitioned table. New month partitions inherit this index.
CREATE INDEX idx_mcp_audit_env_at ON mcp_audit (environment_id, at DESC);

CREATE OR REPLACE FUNCTION mockora_ensure_audit_month(ts timestamptz) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  start_ts timestamptz := date_trunc('month', ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  end_ts timestamptz := start_ts + interval '1 month';
  part text := 'mcp_audit_p_' || to_char(start_ts AT TIME ZONE 'UTC', 'YYYY_MM');
BEGIN
  IF to_regclass(part) IS NOT NULL THEN
    RETURN;
  END IF;
  EXECUTE format(
    'CREATE TABLE %I PARTITION OF mcp_audit FOR VALUES FROM (%L) TO (%L)',
    part, start_ts, end_ts
  );
END $$;

CREATE OR REPLACE FUNCTION mockora_prune_audit(retention_days integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  part record;
  dropped integer := 0;
  month_start date;
  cutoff timestamptz := now() - make_interval(days => retention_days);
BEGIN
  IF retention_days IS NULL OR retention_days <= 0 THEN
    RETURN 0;
  END IF;
  FOR part IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'mcp_audit'::regclass
      AND c.relname ~ '^mcp_audit_p_[0-9]{4}_[0-9]{2}$'
  LOOP
    month_start := to_date(substring(part.relname from '([0-9]{4}_[0-9]{2})$'), 'YYYY_MM');
    IF (month_start + interval '1 month') < cutoff THEN
      EXECUTE format('DROP TABLE %I', part.relname);
      dropped := dropped + 1;
    END IF;
  END LOOP;
  DELETE FROM mcp_audit_p_hist WHERE at < cutoff;
  RETURN dropped;
END $$;

DROP FUNCTION mockora_uuid_or_null(text);

-- ---- timestamps that updates were missing ----
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE environment_tokens ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE environment_fences ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE principal_roles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE instance_secrets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE route_index ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE OR REPLACE FUNCTION mockora_set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END $$;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'api_keys', 'invitations', 'environment_tokens', 'environment_fences',
    'instance_secrets', 'principal_roles', 'resource_members',
    'organizations', 'workspaces', 'environments', 'route_index'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', tbl || '_set_updated_at', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION mockora_set_updated_at()',
      tbl || '_set_updated_at', tbl
    );
  END LOOP;
END $$;

-- ---- RLS as a data-model guard for a non-owner role ----
-- The table owner (the API) bypasses these. A restricted role must
-- SET mockora.organization_id to a uuid and then sees only that organization.
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organizations', 'workspaces', 'environments', 'route_index',
    'cassette_interactions', 'invitations', 'resource_members', 'api_keys'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS mockora_org_isolation ON %I', tbl);
  END LOOP;
END $$;

CREATE POLICY mockora_org_isolation ON organizations
  FOR ALL
  USING (id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);

CREATE POLICY mockora_org_isolation ON workspaces
  FOR ALL
  USING (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);

CREATE POLICY mockora_org_isolation ON environments
  FOR ALL
  USING (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);

CREATE POLICY mockora_org_isolation ON route_index
  FOR ALL
  USING (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);

CREATE POLICY mockora_org_isolation ON cassette_interactions
  FOR ALL
  USING (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);

CREATE POLICY mockora_org_isolation ON invitations
  FOR ALL
  USING (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);

CREATE POLICY mockora_org_isolation ON resource_members
  FOR ALL
  USING (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);

CREATE POLICY mockora_org_isolation ON api_keys
  FOR ALL
  USING (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('mockora.organization_id', true), '')::uuid);
