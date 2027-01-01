-- Synthetic, disposable-cluster experiment only. This is NOT a migration.
-- The real source, feed, engagement and conversation write paths are not here.
CREATE SCHEMA source_fence_test;
CREATE ROLE source_fence_a LOGIN NOINHERIT NOBYPASSRLS;
CREATE ROLE source_fence_b LOGIN NOINHERIT NOBYPASSRLS;

CREATE TABLE source_fence_test.authorities (
  role_oid oid PRIMARY KEY,
  tenant uuid NOT NULL,
  workspace uuid NOT NULL,
  binding uuid NOT NULL,
  active boolean NOT NULL
);
INSERT INTO source_fence_test.authorities
SELECT oid, '10000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000002',
  CASE rolname WHEN 'source_fence_a' THEN '10000000-0000-4000-8000-000000000003'::uuid
               ELSE '10000000-0000-4000-8000-000000000004'::uuid END, true
FROM pg_catalog.pg_roles WHERE rolname IN ('source_fence_a', 'source_fence_b');

-- Every permitted write retains a SHARE lock on its authority row until the
-- transaction ends. Revocation must UPDATE that exact row and wait for it;
-- it must never treat a timeout or a NOLOGIN change as confirmed closure.
CREATE FUNCTION source_fence_test.authorized(p_tenant uuid, p_workspace uuid, p_binding uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM source_fence_test.authorities a
  WHERE a.role_oid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = session_user)
    AND a.tenant = p_tenant AND a.workspace = p_workspace
    AND a.binding = p_binding AND a.active
  FOR SHARE;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION source_fence_test.authorized(uuid, uuid, uuid) FROM PUBLIC;

CREATE TABLE source_fence_test.items (
  id integer PRIMARY KEY, tenant uuid NOT NULL, workspace uuid NOT NULL,
  binding uuid NOT NULL, payload text NOT NULL
);
ALTER TABLE source_fence_test.items ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_fence_test.items FORCE ROW LEVEL SECURITY;
CREATE POLICY source_fence ON source_fence_test.items
  USING (source_fence_test.authorized(tenant, workspace, binding))
  WITH CHECK (source_fence_test.authorized(tenant, workspace, binding));
GRANT USAGE ON SCHEMA source_fence_test TO source_fence_a, source_fence_b;
GRANT EXECUTE ON FUNCTION source_fence_test.authorized(uuid, uuid, uuid)
  TO source_fence_a, source_fence_b;
GRANT SELECT, INSERT, UPDATE, DELETE ON source_fence_test.items
  TO source_fence_a, source_fence_b;

-- Synthetic read authority experiment; this superuser-owned function is not a migration.
CREATE ROLE source_fence_reader LOGIN NOINHERIT NOBYPASSRLS;
CREATE TABLE source_fence_test.reader_scopes (
  role_oid oid PRIMARY KEY, role_name text NOT NULL UNIQUE,
  tenant uuid NOT NULL, workspace uuid NOT NULL
);
INSERT INTO source_fence_test.reader_scopes
SELECT oid, rolname, '10000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000002'
FROM pg_catalog.pg_roles WHERE rolname = 'source_fence_reader';
CREATE FUNCTION source_fence_test.lock_workspace_items(p_tenant uuid, p_workspace uuid)
RETURNS TABLE (id integer, payload text) LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM source_fence_test.reader_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid = s.role_oid AND r.rolname = s.role_name
    WHERE r.rolname = session_user AND s.tenant = p_tenant AND s.workspace = p_workspace
    FOR SHARE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reader scope denied' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT i.id, i.payload FROM source_fence_test.items i
    WHERE i.tenant = p_tenant AND i.workspace = p_workspace ORDER BY i.id FOR SHARE OF i;
END;
$$;
REVOKE ALL ON FUNCTION source_fence_test.lock_workspace_items(uuid, uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA source_fence_test TO source_fence_reader;
GRANT EXECUTE ON FUNCTION source_fence_test.lock_workspace_items(uuid, uuid) TO source_fence_reader;
