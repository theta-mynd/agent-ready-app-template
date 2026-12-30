-- Add member profile fields, email-based tenant invitations with strict RLS,
-- and SECURITY DEFINER invitation acceptance helpers in the `app` schema.

ALTER TABLE app.tenant_memberships
  ADD COLUMN IF NOT EXISTS email text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS display_name text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS app.tenant_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES app.tenants(id) ON DELETE CASCADE,
  email text NOT NULL CHECK (
    email = lower(btrim(email))
    AND char_length(email) BETWEEN 3 AND 254
    AND position('@' IN email) > 1
  ),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  invited_by_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

CREATE INDEX IF NOT EXISTS tenant_invitations_email_idx
  ON app.tenant_invitations (email);

-- Enable AND force Row-Level Security on tenant_invitations.
ALTER TABLE app.tenant_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_invitations_tenant_isolation ON app.tenant_invitations;
CREATE POLICY tenant_invitations_tenant_isolation ON app.tenant_invitations
  AS PERMISSIVE
  FOR ALL
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

-- Allow the migration owner role (used solely by SECURITY DEFINER helpers and
-- the operator CLI, never by runtime serving connections) to manage pending
-- invitations even when running as a non-superuser role (e.g. Cloud SQL migrator_user).
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS tenant_invitations_migrator_definer_access ON app.tenant_invitations';
  EXECUTE format(
    'CREATE POLICY tenant_invitations_migrator_definer_access ON app.tenant_invitations AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)',
    current_user
  );
END
$$;

-- Update ensure_personal_tenant so newly created personal memberships persist
-- email and display_name for member listing screens.
CREATE OR REPLACE FUNCTION app.ensure_personal_tenant(
  p_user_id text,
  p_display_name text,
  p_email text
)
RETURNS TABLE (
  id uuid,
  name text,
  slug text,
  role text,
  is_personal boolean,
  created_at timestamptz,
  created boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_temp
AS $$
DECLARE
  v_user_id text;
  v_email text;
  v_display_name text;
  v_name text;
  v_tenant_id uuid;
  v_slug text;
  v_created_at timestamptz;
BEGIN
  v_user_id := nullif(btrim(COALESCE(p_user_id, '')), '');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id must not be empty' USING ERRCODE = '22023';
  END IF;

  v_email := lower(btrim(COALESCE(p_email, '')));
  v_display_name := left(btrim(COALESCE(p_display_name, '')), 120);

  -- Serialize personal-tenant creation for the same user across concurrent requests.
  PERFORM pg_advisory_xact_lock(hashtextextended('ensure_personal_tenant:' || v_user_id, 0));

  RETURN QUERY
  SELECT
    t.id,
    t.name,
    t.slug,
    tm.role,
    t.is_personal,
    t.created_at,
    false AS created
  FROM app.tenants AS t
  INNER JOIN app.tenant_memberships AS tm
    ON tm.tenant_id = t.id
  WHERE tm.user_id = v_user_id
    AND t.is_personal = true
  ORDER BY t.created_at ASC, t.id ASC
  LIMIT 1;

  IF FOUND THEN
    RETURN;
  END IF;

  v_name := left(
    COALESCE(
      nullif(v_display_name, ''),
      nullif(split_part(v_email, '@', 1), ''),
      'Personal Workspace'
    ),
    120
  );

  v_tenant_id := gen_random_uuid();
  v_slug := 'personal-' || replace(v_tenant_id::text, '-', '');

  INSERT INTO app.tenants (id, name, slug, is_personal)
  VALUES (v_tenant_id, v_name, v_slug, true)
  RETURNING app.tenants.created_at INTO v_created_at;

  INSERT INTO app.tenant_memberships (tenant_id, user_id, role, email, display_name)
  VALUES (v_tenant_id, v_user_id, 'owner', v_email, v_display_name);

  RETURN QUERY
  SELECT
    v_tenant_id,
    v_name,
    v_slug,
    'owner'::text,
    true,
    v_created_at,
    true;
END;
$$;

-- Atomically convert pending email invitations into tenant memberships for a
-- verified user, and backfill blank email/display_name fields on existing rows.
-- Returns the number of invitations consumed.
CREATE OR REPLACE FUNCTION app.accept_pending_invitations(
  p_user_id text,
  p_email text,
  p_display_name text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = app, pg_temp
AS $$
DECLARE
  v_user_id text;
  v_email text;
  v_display_name text;
  v_inv record;
  v_count integer := 0;
BEGIN
  v_user_id := nullif(btrim(COALESCE(p_user_id, '')), '');
  v_email := lower(btrim(COALESCE(p_email, '')));
  v_display_name := left(btrim(COALESCE(p_display_name, '')), 120);

  IF v_user_id IS NULL OR v_email = '' THEN
    RETURN 0;
  END IF;

  -- Backfill empty profile fields on existing memberships for this user.
  UPDATE app.tenant_memberships AS tm
  SET
    email = CASE WHEN tm.email = '' THEN v_email ELSE tm.email END,
    display_name = CASE WHEN tm.display_name = '' AND v_display_name <> '' THEN v_display_name ELSE tm.display_name END
  WHERE tm.user_id = v_user_id
    AND (tm.email = '' OR (tm.display_name = '' AND v_display_name <> ''));

  -- Fast path when there are no pending invitations for this email.
  IF NOT EXISTS (
    SELECT 1
    FROM app.tenant_invitations AS ti
    WHERE ti.email = v_email
  ) THEN
    RETURN 0;
  END IF;

  -- Serialize concurrent invitation acceptance for the same email.
  PERFORM pg_advisory_xact_lock(hashtextextended('accept_pending_invitations:' || v_email, 0));

  FOR v_inv IN
    DELETE FROM app.tenant_invitations AS ti
    WHERE ti.email = v_email
    RETURNING ti.tenant_id, ti.role
  LOOP
    INSERT INTO app.tenant_memberships (tenant_id, user_id, role, email, display_name)
    VALUES (v_inv.tenant_id, v_user_id, v_inv.role, v_email, v_display_name)
    ON CONFLICT (tenant_id, user_id) DO UPDATE
    SET
      role = CASE
        WHEN (CASE app.tenant_memberships.role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 WHEN 'member' THEN 1 ELSE 0 END)
           >= (CASE EXCLUDED.role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 WHEN 'member' THEN 1 ELSE 0 END)
          THEN app.tenant_memberships.role
        ELSE EXCLUDED.role
      END,
      email = CASE WHEN EXCLUDED.email <> '' THEN EXCLUDED.email ELSE app.tenant_memberships.email END,
      display_name = CASE WHEN EXCLUDED.display_name <> '' THEN EXCLUDED.display_name ELSE app.tenant_memberships.display_name END;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION app.accept_pending_invitations(text, text, text) FROM PUBLIC;

DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['app_user', 'api_user']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE app.tenant_invitations TO %I', v_role);
      EXECUTE format('GRANT EXECUTE ON FUNCTION app.accept_pending_invitations(text, text, text) TO %I', v_role);
    END IF;
  END LOOP;
END
$$;
