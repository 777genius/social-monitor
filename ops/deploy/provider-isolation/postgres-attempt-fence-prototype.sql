-- Synthetic disposable-cluster experiment only; not a production migration.
-- This models cursor authority alone, not scheduling, credential delivery or external effects.
CREATE ROLE attempt_fence_owner NOLOGIN NOINHERIT NOBYPASSRLS;
CREATE ROLE attempt_fence_old LOGIN NOINHERIT NOBYPASSRLS;
CREATE ROLE attempt_fence_new LOGIN NOINHERIT NOBYPASSRLS;
CREATE ROLE attempt_fence_b LOGIN NOINHERIT NOBYPASSRLS;
CREATE SCHEMA attempt_fence_test AUTHORIZATION attempt_fence_owner;
SET ROLE attempt_fence_owner;
CREATE TABLE attempt_fence_test.admissions (
  id uuid PRIMARY KEY, tenant uuid NOT NULL, workspace uuid NOT NULL,
  binding uuid NOT NULL, job uuid NOT NULL, active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX attempt_fence_one_active ON attempt_fence_test.admissions(tenant,workspace,binding) WHERE active;
CREATE TABLE attempt_fence_test.role_attempts (
  role_oid oid PRIMARY KEY, role_name text NOT NULL UNIQUE,
  admission uuid NOT NULL UNIQUE REFERENCES attempt_fence_test.admissions(id),
  tenant uuid NOT NULL, workspace uuid NOT NULL, binding uuid NOT NULL, job uuid NOT NULL
);
CREATE FUNCTION attempt_fence_test.guard_role_attempt()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'attempt identity is immutable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER immutable_role_attempt BEFORE UPDATE OR DELETE ON attempt_fence_test.role_attempts
  FOR EACH ROW EXECUTE FUNCTION attempt_fence_test.guard_role_attempt();
CREATE TRIGGER no_truncate_role_attempt BEFORE TRUNCATE ON attempt_fence_test.role_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION attempt_fence_test.guard_role_attempt();
CREATE FUNCTION attempt_fence_test.guard_admission()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'admission identity cannot be erased' USING ERRCODE='23514'; END IF;
  IF (NEW.id,NEW.tenant,NEW.workspace,NEW.binding,NEW.job) IS DISTINCT FROM
     (OLD.id,OLD.tenant,OLD.workspace,OLD.binding,OLD.job) OR NOT OLD.active OR NEW.active THEN
    RAISE EXCEPTION 'admission can only be retired once' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_admission BEFORE UPDATE OR DELETE ON attempt_fence_test.admissions
  FOR EACH ROW EXECUTE FUNCTION attempt_fence_test.guard_admission();
CREATE TRIGGER no_truncate_admission BEFORE TRUNCATE ON attempt_fence_test.admissions
  FOR EACH STATEMENT EXECUTE FUNCTION attempt_fence_test.guard_admission();
-- The non-superuser definer has only its own private FORCE-RLS rows; source
-- logins cannot read or change either authority table.
ALTER TABLE attempt_fence_test.role_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_fence_test.role_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_roles ON attempt_fence_test.role_attempts TO attempt_fence_owner USING (true) WITH CHECK (true);
ALTER TABLE attempt_fence_test.admissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_fence_test.admissions FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_admissions ON attempt_fence_test.admissions TO attempt_fence_owner USING (true) WITH CHECK (true);
CREATE FUNCTION attempt_fence_test.authorized(p_tenant uuid,p_workspace uuid,p_binding uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM attempt_fence_test.role_attempts r
    JOIN pg_catalog.pg_roles pr ON pr.oid=r.role_oid AND pr.rolname=r.role_name
    JOIN attempt_fence_test.admissions a ON a.id=r.admission AND a.job=r.job
      AND a.tenant=r.tenant AND a.workspace=r.workspace AND a.binding=r.binding
  WHERE pr.rolname=session_user AND a.active AND r.tenant=p_tenant
    AND r.workspace=p_workspace AND r.binding=p_binding
  FOR SHARE OF r,a;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION attempt_fence_test.authorized(uuid,uuid,uuid) FROM PUBLIC;
CREATE TABLE attempt_fence_test.cursors (
  tenant uuid NOT NULL, workspace uuid NOT NULL, binding uuid NOT NULL,
  payload text NOT NULL, PRIMARY KEY (tenant,workspace,binding)
);
ALTER TABLE attempt_fence_test.cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_fence_test.cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY cursor_scope ON attempt_fence_test.cursors
  USING (attempt_fence_test.authorized(tenant,workspace,binding))
  WITH CHECK (attempt_fence_test.authorized(tenant,workspace,binding));
RESET ROLE;
GRANT USAGE ON SCHEMA attempt_fence_test TO attempt_fence_old,attempt_fence_new,attempt_fence_b;
GRANT EXECUTE ON FUNCTION attempt_fence_test.authorized(uuid,uuid,uuid) TO attempt_fence_old,attempt_fence_new,attempt_fence_b;
GRANT SELECT,INSERT,UPDATE,DELETE ON attempt_fence_test.cursors TO attempt_fence_old,attempt_fence_new,attempt_fence_b;
