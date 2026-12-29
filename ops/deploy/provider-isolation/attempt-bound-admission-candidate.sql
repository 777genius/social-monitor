-- UNINSTALLED EXPERIMENT. Apply only to a disposable test database after the
-- source-admission candidate. No production principal or cutover is provided.
-- A distinct login is bound permanently to one admission and scan job.
BEGIN;
SET LOCAL ROLE "social_monitor_public_schema_owner";

ALTER TABLE public.source_scan_role_scopes ADD COLUMN attempt_admission_id uuid;
ALTER TABLE public.source_scan_role_scopes ADD COLUMN attempt_scan_job_id uuid;
ALTER TABLE public.source_scan_role_scopes ADD COLUMN attempt_job_epoch uuid;
ALTER TABLE public.scan_jobs ADD COLUMN source_attempt_epoch uuid NOT NULL DEFAULT gen_random_uuid();
CREATE FUNCTION public.source_attempt_job_epoch_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.source_attempt_epoch:=gen_random_uuid();
  ELSIF (NEW.id,NEW.tenant_id,NEW.workspace_id,NEW.source_binding_id,NEW.scan_policy_id) IS DISTINCT FROM
      (OLD.id,OLD.tenant_id,OLD.workspace_id,OLD.source_binding_id,OLD.scan_policy_id) THEN
    NEW.source_attempt_epoch:=gen_random_uuid();
  ELSIF NEW.source_attempt_epoch IS DISTINCT FROM OLD.source_attempt_epoch THEN
    RAISE EXCEPTION 'source job epoch is database controlled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.source_attempt_job_epoch_guard() FROM PUBLIC;
CREATE TRIGGER source_attempt_job_epoch_guard BEFORE INSERT OR UPDATE ON public.scan_jobs
  FOR EACH ROW EXECUTE FUNCTION public.source_attempt_job_epoch_guard();
ALTER TABLE public.source_scan_role_scopes ADD CONSTRAINT source_attempt_identity_required CHECK (
  (purpose='scan' AND attempt_admission_id IS NOT NULL AND attempt_scan_job_id IS NOT NULL AND attempt_job_epoch IS NOT NULL)
  OR (purpose='project' AND attempt_admission_id IS NULL AND attempt_scan_job_id IS NULL AND attempt_job_epoch IS NULL));
CREATE UNIQUE INDEX source_attempt_admission_identity ON public.source_scan_role_scopes(attempt_admission_id)
  WHERE attempt_admission_id IS NOT NULL;
CREATE INDEX source_attempt_job_identity ON public.source_scan_role_scopes(tenant_id,workspace_id,attempt_scan_job_id)
  WHERE attempt_scan_job_id IS NOT NULL;

CREATE FUNCTION public.source_attempt_identity_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF (NEW.attempt_admission_id,NEW.attempt_scan_job_id,NEW.attempt_job_epoch) IS DISTINCT FROM
      (OLD.attempt_admission_id,OLD.attempt_scan_job_id,OLD.attempt_job_epoch) THEN
    RAISE EXCEPTION 'source attempt identity is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_attempt_identity_immutable BEFORE UPDATE ON public.source_scan_role_scopes
  FOR EACH ROW EXECUTE FUNCTION public.source_attempt_identity_immutable();

-- A pre-provisioned login cannot be assigned a job from another binding.
-- This does not authorize dispatch: the controller still needs a separately
-- verified queue claim and custody of the login.
CREATE FUNCTION public.source_attempt_job_binding_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.purpose='project' THEN RETURN NEW; END IF;
  SELECT j.source_attempt_epoch INTO NEW.attempt_job_epoch FROM public.scan_jobs j WHERE j.id=NEW.attempt_scan_job_id
    AND j.tenant_id=NEW.tenant_id AND j.workspace_id=NEW.workspace_id
    AND j.source_binding_id=NEW.source_binding_id FOR SHARE OF j;
  IF NOT FOUND THEN RAISE EXCEPTION 'source attempt job binding unavailable' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.source_attempt_job_binding_guard() FROM PUBLIC;
-- The existing role lifecycle trigger locks source configuration first.
CREATE TRIGGER zz_source_attempt_job_binding_guard BEFORE INSERT ON public.source_scan_role_scopes
  FOR EACH ROW EXECUTE FUNCTION public.source_attempt_job_binding_guard();

CREATE FUNCTION public.source_attempt_scope_matches(
  p_tenant uuid,p_workspace uuid,p_binding uuid,p_provider text,p_admission uuid,p_job uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF p_admission IS NULL OR p_job IS NULL OR
      public.social_monitor_rls_workspace_match(p_tenant,p_workspace) IS DISTINCT FROM TRUE OR
      public.source_scan_scope_matches(p_tenant,p_workspace,p_binding,p_provider) IS DISTINCT FROM TRUE THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    JOIN public.scan_jobs j ON j.id=s.attempt_scan_job_id AND j.tenant_id=s.tenant_id
      AND j.workspace_id=s.workspace_id AND j.source_binding_id=s.source_binding_id
      AND j.source_attempt_epoch=s.attempt_job_epoch
    WHERE r.rolname=session_user AND s.active AND s.purpose='scan'
      AND s.tenant_id=p_tenant AND s.workspace_id=p_workspace AND s.source_binding_id=p_binding
      AND s.provider_key=p_provider AND s.attempt_admission_id=p_admission AND s.attempt_scan_job_id=p_job
    FOR SHARE OF s,j;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.source_attempt_scope_matches(uuid,uuid,uuid,text,uuid,uuid) FROM PUBLIC;

-- The admission UUID comes from the authenticated role mapping, not input
-- supplied by the worker. The caller must keep its transaction open.
CREATE FUNCTION public.source_expected_admission_id(
  p_tenant uuid,p_workspace uuid,p_binding uuid,p_provider text,p_job uuid)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE admission uuid;
BEGIN
  SELECT s.attempt_admission_id INTO admission FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.active AND s.purpose='scan' AND s.tenant_id=p_tenant
      AND s.workspace_id=p_workspace AND s.source_binding_id=p_binding AND s.provider_key=p_provider
      AND s.attempt_scan_job_id=p_job FOR SHARE OF s;
  IF NOT FOUND OR public.source_attempt_scope_matches(p_tenant,p_workspace,p_binding,p_provider,admission,p_job) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'source attempt authority unavailable' USING ERRCODE='42501';
  END IF;
  RETURN admission;
END;
$$;
REVOKE ALL ON FUNCTION public.source_expected_admission_id(uuid,uuid,uuid,text,uuid) FROM PUBLIC;

-- Append-only tombstones prevent a still-connected old role from recreating
-- an admission it already used after its admission row has been deleted.
CREATE TABLE public.source_scan_attempt_claims (
  role_oid bigint PRIMARY KEY,
  role_name text NOT NULL UNIQUE,
  tenant_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  source_binding_id uuid NOT NULL,
  provider_key text NOT NULL,
  admission_id uuid NOT NULL UNIQUE,
  scan_job_id uuid NOT NULL
);
ALTER TABLE public.source_scan_attempt_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.source_scan_attempt_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY source_claim_owner ON public.source_scan_attempt_claims
  TO "social_monitor_public_schema_owner" USING (true) WITH CHECK (true);
REVOKE ALL ON public.source_scan_attempt_claims FROM PUBLIC;
CREATE FUNCTION public.source_attempt_claim_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'source attempt claim cannot be changed' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER source_attempt_claim_row_immutable BEFORE UPDATE OR DELETE ON public.source_scan_attempt_claims
  FOR EACH ROW EXECUTE FUNCTION public.source_attempt_claim_immutable();
CREATE TRIGGER source_attempt_claim_no_truncate BEFORE TRUNCATE ON public.source_scan_attempt_claims
  FOR EACH STATEMENT EXECUTE FUNCTION public.source_attempt_claim_immutable();

CREATE FUNCTION public.source_admission_claim_once()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF public.source_attempt_scope_matches(NEW.tenant_id,NEW.workspace_id,NEW.source_binding_id,
       NEW.provider_key,NEW.id,NEW.scan_job_id) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'source attempt authority unavailable' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.source_scan_attempt_claims(role_oid,role_name,tenant_id,workspace_id,
      source_binding_id,provider_key,admission_id,scan_job_id)
    SELECT s.role_oid,s.role_name,s.tenant_id,s.workspace_id,s.source_binding_id,s.provider_key,
      NEW.id,NEW.scan_job_id FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.active AND s.purpose='scan'
      AND s.attempt_admission_id=NEW.id AND s.attempt_scan_job_id=NEW.scan_job_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'source attempt authority unavailable' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.source_admission_claim_once() FROM PUBLIC;
CREATE TRIGGER source_admission_claim_once BEFORE INSERT ON public.source_scan_admissions
  FOR EACH ROW EXECUTE FUNCTION public.source_admission_claim_once();
CREATE POLICY attempt_scope ON public.source_scan_admissions AS RESTRICTIVE
  USING (public.source_attempt_scope_matches(tenant_id,workspace_id,source_binding_id,provider_key,id,scan_job_id))
  WITH CHECK (public.source_attempt_scope_matches(tenant_id,workspace_id,source_binding_id,provider_key,id,scan_job_id));
COMMIT;
