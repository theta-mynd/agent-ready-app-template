-- Tenant-scoped immutable file metadata table with strict FORCE RLS.
-- Domain tables reference uploaded files via composite foreign key:
--   FOREIGN KEY (tenant_id, <col>) REFERENCES app.files(tenant_id, id)
-- The daily GC deletes rows older than the configured grace period that no foreign key refers to.

CREATE TABLE IF NOT EXISTS app.files (
  -- No cascade, unlike the other tenant tables: without its row, nothing leads to an S3 object again.
  -- docs/modules/files.md describes how to delete a tenant that has files.
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  purpose text NOT NULL CHECK (char_length(btrim(purpose)) BETWEEN 1 AND 64),
  content_type text NOT NULL CHECK (char_length(btrim(content_type)) BETWEEN 1 AND 128),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256_base64 text NOT NULL CHECK (char_length(sha256_base64) = 44),
  original_filename text CHECK (original_filename IS NULL OR char_length(btrim(original_filename)) BETWEEN 1 AND 255),
  uploaded_by_user_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified')),
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS files_tenant_created_at_idx
  ON app.files (tenant_id, created_at, id);

-- Enable AND force Row-Level Security on app.files.
ALTER TABLE app.files ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.files FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS files_tenant_isolation ON app.files;
CREATE POLICY files_tenant_isolation ON app.files
  AS PERMISSIVE
  FOR ALL
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

-- Allow the migration owner role (used solely by the SECURITY DEFINER lookup helper
-- below, never by runtime serving connections) to discover tenant IDs that have GC
-- candidates even when running as a non-superuser role.
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS files_migrator_definer_access ON app.files';
  EXECUTE format(
    'CREATE POLICY files_migrator_definer_access ON app.files AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)',
    current_user
  );
END
$$;

-- Return only distinct tenant IDs that have files older than `p_older_than`, in ID order.
-- `p_after` is the last tenant of the page before, so that a GC pass reaches every tenant.
-- No object keys, sizes, content types, or user IDs cross tenants; actual FK checks
-- and deletions run strictly per tenant under FORCE RLS.
CREATE OR REPLACE FUNCTION app.list_gc_candidate_file_tenants(
  p_older_than timestamptz,
  p_limit integer DEFAULT 50,
  p_after uuid DEFAULT NULL
)
RETURNS TABLE (
  tenant_id uuid
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = app, pg_temp
AS $$
  SELECT f.tenant_id
  FROM app.files AS f
  WHERE f.created_at < p_older_than
    AND (p_after IS NULL OR f.tenant_id > p_after)
  GROUP BY f.tenant_id
  ORDER BY f.tenant_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
$$;

REVOKE ALL ON FUNCTION app.list_gc_candidate_file_tenants(timestamptz, integer, uuid) FROM PUBLIC;

DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['app_user', 'api_user']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE app.files TO %I', v_role);
      EXECUTE format('GRANT EXECUTE ON FUNCTION app.list_gc_candidate_file_tenants(timestamptz, integer, uuid) TO %I', v_role);
    END IF;
  END LOOP;
END
$$;
