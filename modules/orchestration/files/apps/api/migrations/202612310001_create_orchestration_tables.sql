-- Idempotent cross-domain orchestration tables with strict tenant Row-Level Security (RLS)
-- and a minimal SECURITY DEFINER helper that returns only tenant IDs with unfinished work.

-- Only an operator sets the status 'failed', to end a run that can never finish.
CREATE TABLE IF NOT EXISTS app.orchestrations (
  tenant_id uuid NOT NULL REFERENCES app.tenants(id) ON DELETE CASCADE,
  request_id text NOT NULL CHECK (char_length(btrim(request_id)) BETWEEN 1 AND 128),
  operation text NOT NULL CHECK (char_length(btrim(operation)) BETWEEN 1 AND 128),
  request_payload text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'compensating', 'rejected', 'failed')),
  caller_user_id text NOT NULL,
  response_payload text,
  error_code text,
  error_message text,
  error_reason text,
  lease_expires_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, request_id)
);

CREATE INDEX IF NOT EXISTS orchestrations_unfinished_idx
  ON app.orchestrations (lease_expires_at, created_at)
  WHERE status IN ('running', 'compensating');

CREATE TABLE IF NOT EXISTS app.orchestration_step_results (
  tenant_id uuid NOT NULL REFERENCES app.tenants(id) ON DELETE CASCADE,
  request_id text NOT NULL,
  step_name text NOT NULL CHECK (char_length(btrim(step_name)) BETWEEN 1 AND 128),
  status text NOT NULL CHECK (status IN ('succeeded', 'rejected')),
  result_payload text,
  error_code text,
  error_message text,
  error_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, request_id, step_name),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES app.orchestrations(tenant_id, request_id)
    ON DELETE CASCADE
);

-- Enable AND force Row-Level Security on both orchestration tables.
ALTER TABLE app.orchestrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.orchestrations FORCE ROW LEVEL SECURITY;

ALTER TABLE app.orchestration_step_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.orchestration_step_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS orchestrations_tenant_isolation ON app.orchestrations;
CREATE POLICY orchestrations_tenant_isolation ON app.orchestrations
  AS PERMISSIVE
  FOR ALL
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS orchestration_step_results_tenant_isolation ON app.orchestration_step_results;
CREATE POLICY orchestration_step_results_tenant_isolation ON app.orchestration_step_results
  AS PERMISSIVE
  FOR ALL
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

-- Allow the migration owner role (used solely by the SECURITY DEFINER lookup helper
-- below, never by runtime serving connections) to inspect unfinished tenant IDs even
-- when running as a non-superuser role (e.g. Cloud SQL migrator_user).
-- Intentionally NOT granted on `app.orchestration_step_results`.
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS orchestrations_migrator_definer_access ON app.orchestrations';
  EXECUTE format(
    'CREATE POLICY orchestrations_migrator_definer_access ON app.orchestrations AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)',
    current_user
  );
END
$$;

-- Return only distinct tenant IDs that currently have unfinished orchestrations whose
-- lease has expired. No payloads, request IDs, or caller identifiers cross tenants;
-- actual recovery runs strictly per tenant under FORCE RLS.
CREATE OR REPLACE FUNCTION app.list_unfinished_orchestration_tenants(
  p_limit integer DEFAULT 50
)
RETURNS TABLE (
  tenant_id uuid
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = app, pg_temp
AS $$
  SELECT o.tenant_id
  FROM app.orchestrations AS o
  WHERE o.status IN ('running', 'compensating')
    AND o.lease_expires_at <= now()
  GROUP BY o.tenant_id
  ORDER BY min(o.lease_expires_at) ASC, o.tenant_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
$$;

REVOKE ALL ON FUNCTION app.list_unfinished_orchestration_tenants(integer) FROM PUBLIC;

DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['app_user', 'api_user']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE app.orchestrations TO %I', v_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE app.orchestration_step_results TO %I', v_role);
      EXECUTE format('GRANT EXECUTE ON FUNCTION app.list_unfinished_orchestration_tenants(integer) TO %I', v_role);
    END IF;
  END LOOP;
END
$$;
