-- @social-monitor-forward-migration
-- Candidate only. Drain and physically fence all old writers before cutover;
-- old binaries do not acquire this admission. No expiry authorizes its removal.
BEGIN;
SET LOCAL ROLE "social_monitor_public_schema_owner";
SET LOCAL search_path = public, pg_catalog;
-- Security-relevant changes get a fresh, database-generated generation. Old
-- roles remain invalid even if an administrator later restores the old value.
ALTER TABLE "source_bindings" ADD COLUMN "source_authority_epoch" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "source_catalog_entries" ADD COLUMN "source_authority_epoch" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "capability_profiles" ADD COLUMN "source_authority_epoch" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "scan_jobs" ADD COLUMN "source_attempt_epoch" UUID NOT NULL DEFAULT gen_random_uuid();
CREATE FUNCTION public."source_scan_job_authority_epoch"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN NEW.source_attempt_epoch:=gen_random_uuid();
  ELSIF (NEW.id,NEW.tenant_id,NEW.workspace_id,NEW.source_binding_id,NEW.scan_policy_id,NEW.status) IS DISTINCT FROM
        (OLD.id,OLD.tenant_id,OLD.workspace_id,OLD.source_binding_id,OLD.scan_policy_id,OLD.status) THEN
    NEW.source_attempt_epoch:=gen_random_uuid();
  ELSIF NEW.source_attempt_epoch IS DISTINCT FROM OLD.source_attempt_epoch THEN
    RAISE EXCEPTION 'source job generation is database controlled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_scan_job_authority_epoch BEFORE INSERT OR UPDATE ON "scan_jobs"
  FOR EACH ROW EXECUTE FUNCTION public."source_scan_job_authority_epoch"();
CREATE FUNCTION public."source_binding_authority_epoch"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.source_authority_epoch:=gen_random_uuid();
  ELSIF (NEW.id,NEW.tenant_id,NEW.workspace_id,NEW.interest_id,NEW.source_catalog_entry_id,
         NEW.capability_profile_version,NEW.status,NEW.config,NEW.cursor_reset_requested_at,NEW.deleted_at)
    IS DISTINCT FROM (OLD.id,OLD.tenant_id,OLD.workspace_id,OLD.interest_id,OLD.source_catalog_entry_id,
         OLD.capability_profile_version,OLD.status,OLD.config,OLD.cursor_reset_requested_at,OLD.deleted_at) THEN
    NEW.source_authority_epoch:=gen_random_uuid();
  ELSIF NEW.source_authority_epoch IS DISTINCT FROM OLD.source_authority_epoch THEN
    RAISE EXCEPTION 'source authority generation is database controlled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_binding_authority_epoch BEFORE INSERT OR UPDATE ON "source_bindings"
  FOR EACH ROW EXECUTE FUNCTION public."source_binding_authority_epoch"();
CREATE FUNCTION public."source_catalog_authority_epoch"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.source_authority_epoch:=gen_random_uuid();
  ELSIF (NEW.id,NEW.provider_key,NEW.acquisition_mode,NEW.readiness)
    IS DISTINCT FROM (OLD.id,OLD.provider_key,OLD.acquisition_mode,OLD.readiness) THEN
    NEW.source_authority_epoch:=gen_random_uuid();
  ELSIF NEW.source_authority_epoch IS DISTINCT FROM OLD.source_authority_epoch THEN
    RAISE EXCEPTION 'catalog authority generation is database controlled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_catalog_authority_epoch BEFORE INSERT OR UPDATE ON "source_catalog_entries"
  FOR EACH ROW EXECUTE FUNCTION public."source_catalog_authority_epoch"();
CREATE FUNCTION public."source_profile_authority_epoch"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.source_authority_epoch:=gen_random_uuid();
  ELSIF (NEW.id,NEW.source_id,NEW.version,NEW.schema_version,NEW.config)
    IS DISTINCT FROM (OLD.id,OLD.source_id,OLD.version,OLD.schema_version,OLD.config) THEN
    NEW.source_authority_epoch:=gen_random_uuid();
  ELSIF NEW.source_authority_epoch IS DISTINCT FROM OLD.source_authority_epoch THEN
    RAISE EXCEPTION 'profile authority generation is database controlled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_profile_authority_epoch BEFORE INSERT OR UPDATE ON "capability_profiles"
  FOR EACH ROW EXECUTE FUNCTION public."source_profile_authority_epoch"();
CREATE TABLE "source_scan_role_scopes" (
  "role_oid" BIGINT NOT NULL,
  "role_name" TEXT NOT NULL,
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL,
  "provider_key" TEXT NOT NULL CHECK (length("provider_key")>0),
  "purpose" TEXT NOT NULL DEFAULT 'scan' CHECK ("purpose" IN ('scan','project')),
  "bound_scan_job_id" UUID,
  "bound_admission_id" UUID,
  "bound_job_epoch" UUID,
  CHECK (("bound_scan_job_id" IS NULL AND "bound_admission_id" IS NULL AND "bound_job_epoch" IS NULL) OR
    ("purpose"='scan' AND "bound_scan_job_id" IS NOT NULL AND "bound_admission_id" IS NOT NULL AND "bound_job_epoch" IS NOT NULL)),
  "binding_epoch" UUID NOT NULL,
  "catalog_epoch" UUID NOT NULL,
  "profile_epoch" UUID NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT false,
  "retired_at" TIMESTAMPTZ(6),
  CONSTRAINT "source_scan_role_scopes_pkey" PRIMARY KEY ("role_oid")
);
CREATE UNIQUE INDEX "source_role_bound_admission_key" ON "source_scan_role_scopes" ("bound_admission_id");
CREATE UNIQUE INDEX "source_scan_role_scopes_role_name_key" ON "source_scan_role_scopes" ("role_name");
-- Retired role identities are retained permanently. Only one generation can
-- be active for each source and purpose; another role may be provisioned before cutover.
CREATE UNIQUE INDEX "source_scan_role_scope_active_key"
  ON "source_scan_role_scopes" ("tenant_id", "workspace_id", "source_binding_id", "purpose") WHERE "active";
CREATE INDEX "source_scan_role_scope_lookup_idx"
  ON "source_scan_role_scopes" ("tenant_id", "workspace_id", "source_binding_id");
-- A mapped login must be a dedicated, unprivileged identity. Memberships in
-- either direction are refused: NOINHERIT alone still permits SET ROLE.
CREATE FUNCTION public."source_role_principal_safe"(p_oid BIGINT,p_name TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.oid::bigint=p_oid AND r.rolname=p_name
    AND r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreaterole
    AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolinherit
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))
$$;
REVOKE ALL ON FUNCTION public."source_role_principal_safe"(BIGINT,TEXT) FROM PUBLIC;
CREATE FUNCTION public."source_scan_role_scope_lifecycle"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP IN ('DELETE','TRUNCATE') THEN
    RAISE EXCEPTION 'source role identity cannot be erased' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.active OR NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'source role must be provisioned inactive' USING ERRCODE='23514';
    END IF;
    IF NOT public.source_role_principal_safe(NEW.role_oid,NEW.role_name) THEN
      RAISE EXCEPTION 'source role principal is unsafe' USING ERRCODE='23514';
    END IF;
    IF NEW.bound_scan_job_id IS NOT NULL THEN
      SELECT j.source_attempt_epoch INTO NEW.bound_job_epoch FROM public.scan_jobs j
        WHERE j.id=NEW.bound_scan_job_id AND j.tenant_id=NEW.tenant_id AND j.workspace_id=NEW.workspace_id
          AND j.source_binding_id=NEW.source_binding_id AND j.status='ENQUEUED' FOR SHARE OF j;
      IF NOT FOUND THEN RAISE EXCEPTION 'source role job unavailable' USING ERRCODE='23514'; END IF;
    ELSE NEW.bound_job_epoch:=NULL;
    END IF;
    SELECT b.source_authority_epoch,c.source_authority_epoch,p.source_authority_epoch INTO NEW.binding_epoch,NEW.catalog_epoch,NEW.profile_epoch
      FROM public.source_bindings b JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id
      JOIN public.capability_profiles p ON p.source_id=c.id AND p.version=b.capability_profile_version
      WHERE b.id=NEW.source_binding_id AND b.tenant_id=NEW.tenant_id AND b.workspace_id=NEW.workspace_id
        AND b.status='ENABLED' AND b.deleted_at IS NULL AND c.provider_key=NEW.provider_key FOR SHARE OF b,c,p;
    IF NOT FOUND THEN RAISE EXCEPTION 'source authority scope not found' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.role_oid,NEW.role_name,NEW.tenant_id,NEW.workspace_id,NEW.source_binding_id,NEW.provider_key,NEW.purpose,NEW.bound_scan_job_id,NEW.bound_admission_id,NEW.bound_job_epoch,NEW.binding_epoch,NEW.catalog_epoch,NEW.profile_epoch)
      IS DISTINCT FROM (OLD.role_oid,OLD.role_name,OLD.tenant_id,OLD.workspace_id,OLD.source_binding_id,OLD.provider_key,OLD.purpose,OLD.bound_scan_job_id,OLD.bound_admission_id,OLD.bound_job_epoch,OLD.binding_epoch,OLD.catalog_epoch,OLD.profile_epoch) THEN
    RAISE EXCEPTION 'source role identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    IF OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL OR NEW.active THEN
      RAISE EXCEPTION 'source role retirement is irreversible' USING ERRCODE='23514';
    END IF;
    -- Pending roles can also be retired; do not trust a caller-supplied time.
    NEW.retired_at:=clock_timestamp();
  END IF;
  IF OLD.retired_at IS NOT NULL AND NEW.active THEN
    RAISE EXCEPTION 'retired source role cannot be reactivated' USING ERRCODE='23514';
  END IF;
  IF NOT OLD.active AND NEW.active THEN
    IF NOT public.source_role_principal_safe(NEW.role_oid,NEW.role_name) THEN
      RAISE EXCEPTION 'source role principal is unsafe' USING ERRCODE='23514';
    END IF;
    PERFORM 1 FROM public.source_bindings b JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id
      JOIN public.capability_profiles p ON p.source_id=c.id AND p.version=b.capability_profile_version
      WHERE b.id=NEW.source_binding_id AND b.tenant_id=NEW.tenant_id AND b.workspace_id=NEW.workspace_id
        AND b.status='ENABLED' AND b.deleted_at IS NULL AND c.provider_key=NEW.provider_key
        AND b.source_authority_epoch=NEW.binding_epoch AND c.source_authority_epoch=NEW.catalog_epoch
        AND p.source_authority_epoch=NEW.profile_epoch FOR SHARE OF b,c,p;
    IF NOT FOUND THEN RAISE EXCEPTION 'source authority generation changed' USING ERRCODE='23514'; END IF;
  END IF;
  IF OLD.active AND NOT NEW.active THEN NEW.retired_at:=clock_timestamp(); END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_scan_role_scope_row_lifecycle
  BEFORE INSERT OR UPDATE OR DELETE ON "source_scan_role_scopes"
  FOR EACH ROW EXECUTE FUNCTION public."source_scan_role_scope_lifecycle"();
CREATE TRIGGER source_scan_role_scope_no_truncate
  BEFORE TRUNCATE ON "source_scan_role_scopes"
  FOR EACH STATEMENT EXECUTE FUNCTION public."source_scan_role_scope_lifecycle"();
ALTER TABLE "source_scan_role_scopes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_scan_role_scopes" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "source_scan_role_scopes"
  USING (public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"))
  WITH CHECK (public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"));
CREATE POLICY "scope_owner_access" ON "source_scan_role_scopes"
  TO "social_monitor_public_schema_owner" USING (true) WITH CHECK (true);
REVOKE ALL ON "source_scan_role_scopes" FROM PUBLIC;

-- Source roles must authenticate separately. Unmapped sessions fail closed.
-- A matching authority row is locked until the caller's transaction ends;
-- revocation must wait for it and must not treat a timeout as closure.
CREATE FUNCTION public."source_scan_scope_matches"(p_tenant UUID, p_workspace UUID, p_binding UUID, p_provider TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  -- Check the immutable role mapping and the live source catalog. Hold locks
  -- on all authority rows so a rebind or catalog edit cannot race this write.
  PERFORM 1 FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::BIGINT=s.role_oid AND r.rolname=s.role_name
    JOIN public.source_bindings b ON b.id=s.source_binding_id AND b.tenant_id=s.tenant_id
      AND b.workspace_id=s.workspace_id AND b.status='ENABLED' AND b.deleted_at IS NULL
    JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id AND c.provider_key=s.provider_key
    JOIN public.capability_profiles p ON p.source_id=c.id AND p.version=b.capability_profile_version
    WHERE r.rolname=session_user AND s.tenant_id=p_tenant AND s.workspace_id=p_workspace
      AND s.source_binding_id=p_binding AND s.provider_key=p_provider AND s.active AND s.purpose='scan'
      AND public.source_role_principal_safe(s.role_oid,s.role_name)
      AND (s.bound_scan_job_id IS NULL OR EXISTS (SELECT 1 FROM public.scan_jobs j WHERE j.id=s.bound_scan_job_id
        AND j.tenant_id=s.tenant_id AND j.workspace_id=s.workspace_id AND j.source_binding_id=s.source_binding_id
        AND j.status='ENQUEUED' AND j.source_attempt_epoch=s.bound_job_epoch FOR SHARE OF j))
      AND s.binding_epoch=b.source_authority_epoch AND s.catalog_epoch=c.source_authority_epoch
      AND s.profile_epoch=p.source_authority_epoch FOR SHARE OF s,b,c,p;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public."source_scan_scope_matches"(UUID, UUID, UUID, TEXT) FROM PUBLIC;

-- A distinct login may consume staged data and write projection receipts,
-- but it does not acquire source admission or write source workflow state.
CREATE FUNCTION public."source_projection_scope_matches"(p_tenant UUID,p_workspace UUID,p_binding UUID,p_provider TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    JOIN public.source_bindings b ON b.id=s.source_binding_id AND b.tenant_id=s.tenant_id
      AND b.workspace_id=s.workspace_id AND b.status='ENABLED' AND b.deleted_at IS NULL
    JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id AND c.provider_key=s.provider_key
    JOIN public.capability_profiles p ON p.source_id=c.id AND p.version=b.capability_profile_version
    WHERE r.rolname=session_user AND s.tenant_id=p_tenant AND s.workspace_id=p_workspace
      AND s.source_binding_id=p_binding AND s.provider_key=p_provider AND s.active AND s.purpose='project'
      AND public.source_role_principal_safe(s.role_oid,s.role_name)
      AND s.binding_epoch=b.source_authority_epoch AND s.catalog_epoch=c.source_authority_epoch
      AND s.profile_epoch=p.source_authority_epoch FOR SHARE OF s,b,c,p;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public."source_projection_scope_matches"(UUID,UUID,UUID,TEXT) FROM PUBLIC;


-- Historical staged data is readable only by the same current configuration
-- generation, independently of whether its original job admission remains.
CREATE FUNCTION public."source_observation_generation_matches"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_provider TEXT,
  p_binding_epoch UUID,p_catalog_epoch UUID,p_profile_epoch UUID)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT public.source_scan_scope_matches(p_tenant,p_workspace,p_binding,p_provider)
      AND NOT public.source_projection_scope_matches(p_tenant,p_workspace,p_binding,p_provider) THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.active AND s.tenant_id=p_tenant AND s.workspace_id=p_workspace
      AND s.source_binding_id=p_binding AND s.provider_key=p_provider
      AND s.binding_epoch=p_binding_epoch AND s.catalog_epoch=p_catalog_epoch AND s.profile_epoch=p_profile_epoch);
END;
$$;
REVOKE ALL ON FUNCTION public."source_observation_generation_matches"(UUID,UUID,UUID,TEXT,UUID,UUID,UUID) FROM PUBLIC;


CREATE TABLE "source_scan_admissions" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL,
  "provider_key" TEXT NOT NULL CHECK (length("provider_key")>0),
  "scan_job_id" UUID NOT NULL,
  "acquired_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "source_scan_admissions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "source_scan_admission_scope_key"
  ON "source_scan_admissions" ("tenant_id", "workspace_id", "source_binding_id");
CREATE UNIQUE INDEX "source_scan_admission_job_key"
  ON "source_scan_admissions" ("tenant_id", "workspace_id", "scan_job_id");
-- PostgreSQL row locks require an UPDATE privilege. An admission is never
-- updated in place; requiring deletion and a new identity prevents that
-- lock privilege from becoming permission to rewrite its scope or job.
CREATE FUNCTION public."source_scan_admission_immutable"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'source admission identity is immutable' USING ERRCODE='23514';
END;
$$;
REVOKE ALL ON FUNCTION public."source_scan_admission_immutable"() FROM PUBLIC;
CREATE TRIGGER source_scan_admission_immutable BEFORE UPDATE ON "source_scan_admissions"
  FOR EACH ROW EXECUTE FUNCTION public."source_scan_admission_immutable"();
CREATE TRIGGER source_scan_admission_no_truncate BEFORE TRUNCATE ON "source_scan_admissions"
  FOR EACH STATEMENT EXECUTE FUNCTION public."source_scan_admission_immutable"();
ALTER TABLE "source_scan_admissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_scan_admissions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "source_scan_admissions"
  USING (public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"))
  WITH CHECK (public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"));
CREATE POLICY "source_scope" ON "source_scan_admissions" AS RESTRICTIVE
  USING (public.source_scan_scope_matches("tenant_id", "workspace_id", "source_binding_id", "provider_key"))
  WITH CHECK (public.source_scan_scope_matches("tenant_id", "workspace_id", "source_binding_id", "provider_key"));

-- A source role can optionally be immutable and dedicated to one scan job.
-- Unbound legacy roles remain candidate-only and are not attempt fences.
CREATE FUNCTION public."source_role_job_allowed"(p_job UUID,p_admission UUID)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.purpose='scan' AND s.active
      AND (s.bound_scan_job_id IS NULL OR (s.bound_scan_job_id=p_job AND s.bound_admission_id=p_admission)) FOR SHARE OF s;
  RETURN FOUND;
END;
$$;
GRANT EXECUTE ON FUNCTION public."source_role_job_allowed"(UUID,UUID) TO PUBLIC;
CREATE POLICY "source_role_job" ON "source_scan_admissions" AS RESTRICTIVE
  USING (public.source_role_job_allowed("scan_job_id","id"))
  WITH CHECK (public.source_role_job_allowed("scan_job_id","id"));
-- A job-bound login is consumed when its exact admission is closed. The
-- scope lifecycle makes retirement irreversible; the same credential cannot
-- recreate either that admission or a later job's admission.
CREATE FUNCTION public."source_retire_job_bound_role"()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.source_scan_role_scopes SET active=false
    WHERE active AND purpose='scan' AND bound_scan_job_id=OLD.scan_job_id AND bound_admission_id=OLD.id
      AND tenant_id=OLD.tenant_id AND workspace_id=OLD.workspace_id
      AND source_binding_id=OLD.source_binding_id AND provider_key=OLD.provider_key;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public."source_retire_job_bound_role"() FROM PUBLIC;
CREATE TRIGGER source_retire_job_bound_role AFTER DELETE ON "source_scan_admissions"
  FOR EACH ROW EXECUTE FUNCTION public."source_retire_job_bound_role"();

-- Source workers must not mutate another binding's admitted workflow.
-- The invoker sees only admissions allowed by the existing tenant and source
-- policies. The row lock survives until the protected statement's transaction
-- ends; absence or revocation is not treated as permission to finish a job.
CREATE FUNCTION public."source_active_admission_matches"(
  p_tenant UUID, p_workspace UUID, p_binding UUID, p_job UUID)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.source_scan_admissions a
    WHERE a.tenant_id=p_tenant AND a.workspace_id=p_workspace AND a.source_binding_id=p_binding
      AND (p_job IS NULL OR a.scan_job_id=p_job) FOR SHARE OF a;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public."source_active_admission_matches"(UUID,UUID,UUID,UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public."source_active_admission_matches"(UUID,UUID,UUID,UUID)
  TO "social_monitor_public_schema_owner";

-- Resolve a preassigned admission only for the authenticated job-specific
-- role and the still-enqueued job. The acquisition transaction locks both.
CREATE FUNCTION public."source_expected_admission_id"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_provider TEXT,p_job UUID)
RETURNS UUID LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE expected UUID;
BEGIN
  IF public.social_monitor_rls_workspace_match(p_tenant,p_workspace) IS DISTINCT FROM TRUE OR
     public.source_scan_scope_matches(p_tenant,p_workspace,p_binding,p_provider) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'source attempt authority unavailable' USING ERRCODE='42501';
  END IF;
  SELECT s.bound_admission_id INTO expected FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    JOIN public.scan_jobs j ON j.id=s.bound_scan_job_id AND j.tenant_id=s.tenant_id
      AND j.workspace_id=s.workspace_id AND j.source_binding_id=s.source_binding_id AND j.status='ENQUEUED'
      AND j.source_attempt_epoch=s.bound_job_epoch
    WHERE r.rolname=session_user AND s.active AND s.purpose='scan' AND s.tenant_id=p_tenant
      AND s.workspace_id=p_workspace AND s.source_binding_id=p_binding AND s.provider_key=p_provider
      AND s.bound_scan_job_id=p_job AND s.bound_admission_id IS NOT NULL FOR SHARE OF s,j;
  IF NOT FOUND THEN RAISE EXCEPTION 'source attempt authority unavailable' USING ERRCODE='42501'; END IF;
  RETURN expected;
END;
$$;
REVOKE ALL ON FUNCTION public."source_expected_admission_id"(UUID,UUID,UUID,TEXT,UUID) FROM PUBLIC;

-- A separately provisioned system dispatcher may settle queued work after a
-- source admission closes. It cannot use the source admission table as a
-- writer; its SELECT is still constrained by that table's restrictive RLS.
DO $retry_dispatch_permissions$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='social_monitor_tenant_system_runtime') THEN
    GRANT SELECT ON public."source_scan_admissions" TO "social_monitor_tenant_system_runtime";
    GRANT EXECUTE ON FUNCTION public."source_scan_scope_matches"(UUID,UUID,UUID,TEXT),
      public."source_active_admission_matches"(UUID,UUID,UUID,UUID)
      TO "social_monitor_tenant_system_runtime";
  END IF;
END;
$retry_dispatch_permissions$;

-- Lease rows have no binding column. Admission RLS restricts the invoker to
-- its authenticated source, and the exact non-null job identifies the row to
-- lock until the caller's transaction ends.
CREATE FUNCTION public."source_active_job_admission_matches"(p_tenant UUID,p_workspace UUID,p_job UUID)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF p_tenant IS NULL OR p_workspace IS NULL OR p_job IS NULL THEN RETURN false; END IF;
  PERFORM 1 FROM public.source_scan_admissions a WHERE a.tenant_id=p_tenant AND a.workspace_id=p_workspace
    AND a.scan_job_id=p_job FOR SHARE OF a;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public."source_active_job_admission_matches"(UUID,UUID,UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public."source_active_job_admission_matches"(UUID,UUID,UUID)
  TO "social_monitor_public_schema_owner";

-- A job lease is usable only through its own source admission. The caller must
-- insert admission first and delete the job lease before deleting admission.
ALTER TABLE "scan_leases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scan_leases" FORCE ROW LEVEL SECURITY;
CREATE POLICY "source_scope" ON "scan_leases" AS RESTRICTIVE
  USING (public.source_active_job_admission_matches("tenant_id","workspace_id","scan_job_id"))
  WITH CHECK (public.source_active_job_admission_matches("tenant_id","workspace_id","scan_job_id"));
-- These source-owned workflow rows require the caller's live, independently
-- scoped admission as well as the existing permissive tenant policy. Worker
-- credentials without a mapping fail closed. This intentionally also blocks
-- legacy readers/schedulers until a separate, audited authority is provided.
-- Legacy cursor ownership is unknown: preserve it as NULL and never infer its
-- provider from today's configuration. New scans start without that cursor.
ALTER TABLE "cursor_checkpoints" ADD COLUMN "provider_key" TEXT;
ALTER TABLE "cursor_checkpoints" ADD COLUMN "binding_epoch" UUID,
  ADD COLUMN "catalog_epoch" UUID, ADD COLUMN "profile_epoch" UUID;
ALTER TABLE "cursor_checkpoints" ADD CONSTRAINT "cursor_generation_complete" CHECK (
  ("binding_epoch" IS NULL AND "catalog_epoch" IS NULL AND "profile_epoch" IS NULL)
  OR ("provider_key" IS NOT NULL AND "binding_epoch" IS NOT NULL AND "catalog_epoch" IS NOT NULL AND "profile_epoch" IS NOT NULL));
DROP INDEX "cursor_checkpoints_tenant_id_source_binding_id_key";
CREATE UNIQUE INDEX "cursor_checkpoints_generation_key"
  ON "cursor_checkpoints" ("tenant_id", "source_binding_id", "provider_key", "binding_epoch", "catalog_epoch", "profile_epoch");

-- Generation is derived from the authenticated scan principal, never supplied
-- by the provider. Keep authority and this exact admission locked until the
-- caller's statement completes; absence is an error, not an empty checkpoint.
CREATE FUNCTION public."source_scan_cursor_generation"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_provider TEXT,p_admission UUID,p_job UUID)
RETURNS TABLE(binding_epoch UUID,catalog_epoch UUID,profile_epoch UUID)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF public.social_monitor_rls_workspace_match(p_tenant,p_workspace) IS DISTINCT FROM TRUE
      OR public.source_scan_scope_matches(p_tenant,p_workspace,p_binding,p_provider) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'source cursor authority unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.source_scan_admissions a WHERE a.id=p_admission AND a.scan_job_id=p_job
    AND a.tenant_id=p_tenant AND a.workspace_id=p_workspace AND a.source_binding_id=p_binding
    AND a.provider_key=p_provider FOR SHARE OF a;
  IF NOT FOUND THEN RAISE EXCEPTION 'source cursor admission unavailable' USING ERRCODE='42501'; END IF;
  RETURN QUERY SELECT s.binding_epoch,s.catalog_epoch,s.profile_epoch FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.active AND s.purpose='scan' AND s.tenant_id=p_tenant
      AND s.workspace_id=p_workspace AND s.source_binding_id=p_binding AND s.provider_key=p_provider;
  IF NOT FOUND THEN RAISE EXCEPTION 'source cursor authority unavailable' USING ERRCODE='42501'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public."source_scan_cursor_generation"(UUID,UUID,UUID,TEXT,UUID,UUID) FROM PUBLIC;

CREATE FUNCTION public."source_scan_cursor_generation_matches"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_provider TEXT,p_binding_epoch UUID,p_catalog_epoch UUID,p_profile_epoch UUID)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF public.source_scan_scope_matches(p_tenant,p_workspace,p_binding,p_provider) IS DISTINCT FROM TRUE THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.active AND s.purpose='scan' AND s.tenant_id=p_tenant
      AND s.workspace_id=p_workspace AND s.source_binding_id=p_binding AND s.provider_key=p_provider
      AND s.binding_epoch=p_binding_epoch AND s.catalog_epoch=p_catalog_epoch AND s.profile_epoch=p_profile_epoch);
END;
$$;
REVOKE ALL ON FUNCTION public."source_scan_cursor_generation_matches"(UUID,UUID,UUID,TEXT,UUID,UUID,UUID) FROM PUBLIC;

-- Raw cursor statements must hold the admission too, not merely observe it:
-- revocation cannot finish while an accepted SELECT or write is in flight.
CREATE FUNCTION public."source_scan_cursor_admission_matches"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_provider TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF public.social_monitor_rls_workspace_match(p_tenant,p_workspace) IS DISTINCT FROM TRUE
      OR public.source_scan_scope_matches(p_tenant,p_workspace,p_binding,p_provider) IS DISTINCT FROM TRUE THEN RETURN false; END IF;
  PERFORM 1 FROM public.source_scan_admissions a WHERE a.tenant_id=p_tenant AND a.workspace_id=p_workspace
    AND a.source_binding_id=p_binding AND a.provider_key=p_provider FOR SHARE OF a;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public."source_scan_cursor_admission_matches"(UUID,UUID,UUID,TEXT) FROM PUBLIC;
ALTER TABLE "cursor_checkpoints" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cursor_checkpoints" FORCE ROW LEVEL SECURITY;
CREATE POLICY "source_scope" ON "cursor_checkpoints" AS RESTRICTIVE
  USING (public.source_scan_cursor_generation_matches("tenant_id","workspace_id","source_binding_id","provider_key",
    "binding_epoch","catalog_epoch","profile_epoch") AND
    public.source_scan_cursor_admission_matches("tenant_id","workspace_id","source_binding_id","provider_key"))
  WITH CHECK (public.source_scan_cursor_generation_matches("tenant_id","workspace_id","source_binding_id","provider_key",
    "binding_epoch","catalog_epoch","profile_epoch") AND
    public.source_scan_cursor_admission_matches("tenant_id","workspace_id","source_binding_id","provider_key"));

ALTER TABLE "scan_attempts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scan_attempts" FORCE ROW LEVEL SECURITY;
CREATE POLICY "source_scope" ON "scan_attempts" AS RESTRICTIVE
  USING (public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id"))
  WITH CHECK (public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id"));

ALTER TABLE "scan_failure_queue_entries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scan_failure_queue_entries" FORCE ROW LEVEL SECURITY;
CREATE POLICY "source_scope" ON "scan_failure_queue_entries" AS RESTRICTIVE
  USING (CASE WHEN pg_catalog.pg_has_role(current_user,'social_monitor_tenant_system_runtime','USAGE') THEN true
    ELSE public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id") AND EXISTS (SELECT 1 FROM "source_scan_admissions" a
    WHERE a."tenant_id"="scan_failure_queue_entries"."tenant_id" AND a."workspace_id"="scan_failure_queue_entries"."workspace_id"
      AND a."source_binding_id"="scan_failure_queue_entries"."source_binding_id" AND a."scan_job_id"="scan_failure_queue_entries"."scan_job_id"
      AND a."provider_key"="scan_failure_queue_entries"."provider_key") END)
  WITH CHECK (CASE WHEN pg_catalog.pg_has_role(current_user,'social_monitor_tenant_system_runtime','USAGE') THEN true
    ELSE public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id") AND EXISTS (SELECT 1 FROM "source_scan_admissions" a
    WHERE a."tenant_id"="scan_failure_queue_entries"."tenant_id" AND a."workspace_id"="scan_failure_queue_entries"."workspace_id"
      AND a."source_binding_id"="scan_failure_queue_entries"."source_binding_id" AND a."scan_job_id"="scan_failure_queue_entries"."scan_job_id"
      AND a."provider_key"="scan_failure_queue_entries"."provider_key") END);

-- The owner exception is reserved for audited SECURITY DEFINER recovery and
-- migration operations. No source role may inherit or assume that owner.
-- Unmapped schedulers and API roles fail closed until distinct authorities exist.
ALTER TABLE "scan_policies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scan_policies" FORCE ROW LEVEL SECURITY;
CREATE POLICY "maintenance_owner_access" ON "scan_policies"
  TO "social_monitor_public_schema_owner" USING (true) WITH CHECK (true);
CREATE POLICY "source_scope" ON "scan_policies" AS RESTRICTIVE
  USING (CASE WHEN current_user='social_monitor_public_schema_owner' OR
      pg_catalog.pg_has_role(current_user,'social_monitor_tenant_system_runtime','USAGE') THEN true ELSE
    public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id",NULL) END)
  WITH CHECK (CASE WHEN current_user='social_monitor_public_schema_owner' OR
      pg_catalog.pg_has_role(current_user,'social_monitor_tenant_system_runtime','USAGE') THEN true ELSE
    public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id",NULL) END);

-- Delay the policy row lock until a source branch actually needs it. The
-- invoker still needs its own table privileges and remains subject to RLS.
CREATE FUNCTION public."source_scan_job_policy_matches"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_policy UUID)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.scan_policies p WHERE p.id=p_policy AND p.tenant_id=p_tenant
    AND p.workspace_id=p_workspace AND p.source_binding_id=p_binding FOR SHARE OF p;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public."source_scan_job_policy_matches"(UUID,UUID,UUID,UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public."source_scan_job_policy_matches"(UUID,UUID,UUID,UUID)
  TO "social_monitor_public_schema_owner", "social_monitor_reader_summary_publication_owner";
GRANT EXECUTE ON FUNCTION public."source_active_admission_matches"(UUID,UUID,UUID,UUID)
  TO "social_monitor_reader_summary_publication_owner";
DO $system_job_policy_permission$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='social_monitor_tenant_system_runtime') THEN
    GRANT EXECUTE ON FUNCTION public."source_scan_job_policy_matches"(UUID,UUID,UUID,UUID)
      TO "social_monitor_tenant_system_runtime";
  END IF;
END;
$system_job_policy_permission$;

ALTER TABLE "scan_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scan_jobs" FORCE ROW LEVEL SECURITY;
CREATE POLICY "maintenance_owner_access" ON "scan_jobs"
  TO "social_monitor_public_schema_owner" USING (true) WITH CHECK (true);
CREATE POLICY "source_scope" ON "scan_jobs" AS RESTRICTIVE
  USING (CASE WHEN current_user='social_monitor_public_schema_owner' THEN true
    WHEN current_user='social_monitor_reader_summary_publication_owner' THEN
      current_setting('social_monitor.system_access',true)='false'
      AND "tenant_id"::text=current_setting('social_monitor.tenant_id',true)
      AND "workspace_id"::text=current_setting('social_monitor.workspace_id',true)
    WHEN pg_catalog.pg_has_role(current_user,'social_monitor_tenant_system_runtime','USAGE') THEN true
    ELSE (
    public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","id") AND
    public.source_scan_job_policy_matches("tenant_id","workspace_id","source_binding_id","scan_policy_id")) END)
  WITH CHECK (CASE WHEN current_user='social_monitor_public_schema_owner' THEN true
    WHEN current_user='social_monitor_reader_summary_publication_owner' THEN false
    WHEN pg_catalog.pg_has_role(current_user,'social_monitor_tenant_system_runtime','USAGE') THEN true ELSE (
    public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","id") AND
    public.source_scan_job_policy_matches("tenant_id","workspace_id","source_binding_id","scan_policy_id")) END);
CREATE POLICY "publication_no_delete" ON "scan_jobs" AS RESTRICTIVE FOR DELETE
  USING (current_user<>'social_monitor_reader_summary_publication_owner');
-- Candidate memory belongs to the binding. The owner exception exists solely
-- for tightly controlled SECURITY DEFINER maintenance and trusted migrations;
-- scoped worker roles must never inherit or SET ROLE to the schema owner.
ALTER TABLE "source_candidate_memory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_candidate_memory" FORCE ROW LEVEL SECURITY;
CREATE POLICY "maintenance_owner_access" ON "source_candidate_memory"
  TO "social_monitor_public_schema_owner" USING (true) WITH CHECK (true);
CREATE POLICY "source_scope" ON "source_candidate_memory" AS RESTRICTIVE
  USING (CASE WHEN current_user='social_monitor_public_schema_owner' THEN true ELSE
    public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id",NULL) AND EXISTS (
    SELECT 1 FROM "source_scan_admissions" a WHERE a."tenant_id"="source_candidate_memory"."tenant_id"
      AND a."workspace_id"="source_candidate_memory"."workspace_id"
      AND a."source_binding_id"="source_candidate_memory"."source_binding_id" AND a."provider_key"="source_candidate_memory"."provider_key") END)
  WITH CHECK (CASE WHEN current_user='social_monitor_public_schema_owner' THEN true ELSE
    public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id",NULL) AND EXISTS (
    SELECT 1 FROM "source_scan_admissions" a WHERE a."tenant_id"="source_candidate_memory"."tenant_id"
      AND a."workspace_id"="source_candidate_memory"."workspace_id"
      AND a."source_binding_id"="source_candidate_memory"."source_binding_id" AND a."provider_key"="source_candidate_memory"."provider_key") END);

-- No source role receives EXECUTE. A separately provisioned maintenance
-- principal may only remove bounded expired rows and cannot read payloads.
-- SKIP LOCKED ensures an in-flight refresh does not block maintenance or get
-- deleted by this transaction. The scheduler/grant are not implemented yet.
CREATE FUNCTION public."purge_expired_source_candidate_memory"(p_before timestamptz, p_limit integer)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE deleted integer;
BEGIN
  IF p_before IS NULL OR p_before>clock_timestamp() OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid candidate memory purge bounds' USING ERRCODE='22023';
  END IF;
  WITH victims AS (
    SELECT c.id FROM public.source_candidate_memory c WHERE c.expires_at<=p_before
      ORDER BY c.expires_at,c.id FOR UPDATE SKIP LOCKED LIMIT p_limit
  )
  DELETE FROM public.source_candidate_memory c USING victims v
    WHERE c.id=v.id AND c.expires_at<=p_before;
  GET DIAGNOSTICS deleted=ROW_COUNT;
  RETURN deleted;
END;
$$;
REVOKE ALL ON FUNCTION public."purge_expired_source_candidate_memory"(timestamptz,integer) FROM PUBLIC;
-- Per-binding durable inbox: no cross-binding canonical identity constraint.
-- Rows are append-only for all non-bypass roles. A later audited materializer,
-- completeness protocol and retention operation are still required.
CREATE TABLE "source_observation_inbox" (
  "id" UUID NOT NULL PRIMARY KEY,
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL,
  "scan_job_id" UUID NOT NULL,
  "provider_key" TEXT NOT NULL CHECK (length("provider_key")>0),
  "external_id" TEXT NOT NULL CHECK (length("external_id")>0),
  "observed_at" TIMESTAMPTZ(6) NOT NULL,
  "payload" JSONB NOT NULL CHECK (jsonb_typeof("payload")='object'),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX "source_observation_inbox_item_key" ON "source_observation_inbox"
  ("tenant_id","workspace_id","source_binding_id","scan_job_id","provider_key","external_id");
CREATE INDEX "source_observation_inbox_scope_idx" ON "source_observation_inbox"
  ("tenant_id","workspace_id","source_binding_id","scan_job_id");
ALTER TABLE "source_observation_inbox" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_observation_inbox" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "source_observation_inbox"
  USING (public.social_monitor_rls_workspace_match("tenant_id","workspace_id"))
  WITH CHECK (public.social_monitor_rls_workspace_match("tenant_id","workspace_id"));
CREATE POLICY "source_insert_scope" ON "source_observation_inbox" AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM "source_scan_admissions" a
    WHERE a."tenant_id"="source_observation_inbox"."tenant_id"
      AND a."workspace_id"="source_observation_inbox"."workspace_id"
      AND a."source_binding_id"="source_observation_inbox"."source_binding_id"
      AND a."scan_job_id"="source_observation_inbox"."scan_job_id" AND a."provider_key"="source_observation_inbox"."provider_key")
    AND public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id"));
CREATE POLICY "no_update" ON "source_observation_inbox" AS RESTRICTIVE FOR UPDATE USING (false) WITH CHECK (false);
CREATE POLICY "no_delete" ON "source_observation_inbox" AS RESTRICTIVE FOR DELETE USING (false);
-- The seal records the exact set submitted by the adapter in the same transaction.
-- It is not proof of provider completeness, publication, or cursor advancement.
CREATE TABLE "source_observation_batches" (
  "id" UUID NOT NULL PRIMARY KEY,
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL,
  "scan_job_id" UUID NOT NULL,
  "provider_key" TEXT NOT NULL CHECK (length("provider_key")>0),
  "observed_at" TIMESTAMPTZ(6) NOT NULL,
  "item_count" INTEGER NOT NULL CHECK ("item_count">=0),
  "payload_digest" TEXT NOT NULL CHECK ("payload_digest" ~ '^[0-9a-f]{64}$'),
  "projection_context_digest" TEXT CHECK ("projection_context_digest" ~ '^[0-9a-f]{64}$'),
  "fetch_evidence" JSONB CHECK ("fetch_evidence" IS NULL OR jsonb_typeof("fetch_evidence")='object'),
  "cursor_envelope" JSONB CHECK ("cursor_envelope" IS NULL OR (
    "fetch_evidence" IS NOT NULL AND jsonb_typeof("cursor_envelope")='object'
    AND octet_length("cursor_envelope"::text) <= 1100000
    AND "cursor_envelope" ?& ARRAY['schemaVersion','algorithm','keyId','nonce','ciphertext','tag']
    AND ("cursor_envelope" - ARRAY['schemaVersion','algorithm','keyId','nonce','ciphertext','tag'])='{}'::jsonb
    AND jsonb_typeof("cursor_envelope"->'schemaVersion')='number' AND "cursor_envelope"->>'schemaVersion'='1'
    AND "cursor_envelope"->>'algorithm'='aes-256-gcm'
    AND jsonb_typeof("cursor_envelope"->'algorithm')='string' AND jsonb_typeof("cursor_envelope"->'keyId')='string'
    AND jsonb_typeof("cursor_envelope"->'nonce')='string' AND jsonb_typeof("cursor_envelope"->'tag')='string'
    AND jsonb_typeof("cursor_envelope"->'ciphertext')='string'
    AND "cursor_envelope"->>'keyId' ~ '^[A-Za-z0-9._-]{1,64}$'
    AND "cursor_envelope"->>'nonce' ~ '^[A-Za-z0-9_-]{16}$'
    AND "cursor_envelope"->>'tag' ~ '^[A-Za-z0-9_-]{22}$'
    AND "cursor_envelope"->>'ciphertext' ~ '^[A-Za-z0-9_-]+$'
  )),
  "binding_epoch" UUID NOT NULL DEFAULT gen_random_uuid(),
  "catalog_epoch" UUID NOT NULL DEFAULT gen_random_uuid(),
  "profile_epoch" UUID NOT NULL DEFAULT gen_random_uuid(),
  "sealed" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX "source_observation_batches_scope_key" ON "source_observation_batches"
  ("tenant_id","workspace_id","source_binding_id","scan_job_id","provider_key");
ALTER TABLE "source_observation_batches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_observation_batches" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "source_observation_batches"
  USING (public.social_monitor_rls_workspace_match("tenant_id","workspace_id"))
  WITH CHECK (public.social_monitor_rls_workspace_match("tenant_id","workspace_id"));
CREATE POLICY "source_read_scope" ON "source_observation_batches" AS RESTRICTIVE FOR SELECT
  USING (public.source_observation_generation_matches("tenant_id","workspace_id","source_binding_id","provider_key",
    "binding_epoch","catalog_epoch","profile_epoch"));
CREATE POLICY "source_read_scope" ON "source_observation_inbox" AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM "source_observation_batches" b
    WHERE b."tenant_id"="source_observation_inbox"."tenant_id"
      AND b."workspace_id"="source_observation_inbox"."workspace_id"
      AND b."source_binding_id"="source_observation_inbox"."source_binding_id"
      AND b."scan_job_id"="source_observation_inbox"."scan_job_id"
      AND b."provider_key"="source_observation_inbox"."provider_key"));
CREATE POLICY "source_insert_scope" ON "source_observation_batches" AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM "source_scan_admissions" a
    WHERE a."tenant_id"="source_observation_batches"."tenant_id"
      AND a."workspace_id"="source_observation_batches"."workspace_id"
      AND a."source_binding_id"="source_observation_batches"."source_binding_id"
      AND a."scan_job_id"="source_observation_batches"."scan_job_id" AND a."provider_key"="source_observation_batches"."provider_key")
    AND public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id"));
CREATE POLICY "source_update_scope" ON "source_observation_batches" AS RESTRICTIVE FOR UPDATE
  USING (EXISTS (SELECT 1 FROM "source_scan_admissions" a
    WHERE a."tenant_id"="source_observation_batches"."tenant_id"
      AND a."workspace_id"="source_observation_batches"."workspace_id"
      AND a."source_binding_id"="source_observation_batches"."source_binding_id"
      AND a."scan_job_id"="source_observation_batches"."scan_job_id" AND a."provider_key"="source_observation_batches"."provider_key")
    AND public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id")) WITH CHECK (EXISTS (SELECT 1 FROM "source_scan_admissions" a
    WHERE a."tenant_id"="source_observation_batches"."tenant_id"
      AND a."workspace_id"="source_observation_batches"."workspace_id"
      AND a."source_binding_id"="source_observation_batches"."source_binding_id"
      AND a."scan_job_id"="source_observation_batches"."scan_job_id" AND a."provider_key"="source_observation_batches"."provider_key")
    AND public.source_active_admission_matches("tenant_id","workspace_id","source_binding_id","scan_job_id"));
CREATE POLICY "seal_only" ON "source_observation_batches" AS RESTRICTIVE FOR UPDATE USING (NOT "sealed") WITH CHECK ("sealed");
CREATE POLICY "no_delete" ON "source_observation_batches" AS RESTRICTIVE FOR DELETE USING (false);
-- Epochs are database controlled; caller-supplied values are overwritten.
CREATE FUNCTION public."source_observation_capture_generation"()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT public.source_scan_scope_matches(NEW.tenant_id,NEW.workspace_id,NEW.source_binding_id,NEW.provider_key) THEN
    RAISE EXCEPTION 'source authority unavailable' USING ERRCODE='42501';
  END IF;
  SELECT s.binding_epoch,s.catalog_epoch,s.profile_epoch INTO NEW.binding_epoch,NEW.catalog_epoch,NEW.profile_epoch
    FROM public.source_scan_role_scopes s JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.active AND s.tenant_id=NEW.tenant_id AND s.workspace_id=NEW.workspace_id
      AND s.source_binding_id=NEW.source_binding_id AND s.provider_key=NEW.provider_key;
  IF NOT FOUND THEN RAISE EXCEPTION 'source authority unavailable' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public."source_observation_capture_generation"() FROM PUBLIC;
CREATE TRIGGER source_observation_capture_generation BEFORE INSERT ON "source_observation_batches"
  FOR EACH ROW EXECUTE FUNCTION public."source_observation_capture_generation"();
-- Lock the batch while inserting each row. Sealing takes the same row lock,
-- so neither a later insert nor a concurrent insert can cross the seal.
CREATE FUNCTION public."source_observation_batch_transition"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.sealed THEN RAISE EXCEPTION 'batch must start unsealed' USING ERRCODE='23514'; END IF;
  ELSIF OLD.sealed OR NOT NEW.sealed OR
      (NEW.id,NEW.tenant_id,NEW.workspace_id,NEW.source_binding_id,NEW.scan_job_id,NEW.provider_key,
       NEW.observed_at,NEW.item_count,NEW.payload_digest,NEW.projection_context_digest,NEW.fetch_evidence,NEW.cursor_envelope,NEW.binding_epoch,NEW.catalog_epoch,NEW.profile_epoch,NEW.created_at)
      IS DISTINCT FROM
      (OLD.id,OLD.tenant_id,OLD.workspace_id,OLD.source_binding_id,OLD.scan_job_id,OLD.provider_key,
       OLD.observed_at,OLD.item_count,OLD.payload_digest,OLD.projection_context_digest,OLD.fetch_evidence,OLD.cursor_envelope,OLD.binding_epoch,OLD.catalog_epoch,OLD.profile_epoch,OLD.created_at) THEN
    RAISE EXCEPTION 'only sealing an unchanged batch is permitted' USING ERRCODE='23514';
  ELSIF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'batch sealing requires read committed isolation' USING ERRCODE='23514';
  ELSIF (SELECT count(*) FROM public.source_observation_inbox i
      WHERE i.tenant_id=NEW.tenant_id AND i.workspace_id=NEW.workspace_id
        AND i.source_binding_id=NEW.source_binding_id AND i.scan_job_id=NEW.scan_job_id
        AND i.provider_key=NEW.provider_key) <> NEW.item_count THEN
    RAISE EXCEPTION 'observation batch count mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_observation_batch_transition BEFORE INSERT OR UPDATE ON "source_observation_batches"
  FOR EACH ROW EXECUTE FUNCTION public."source_observation_batch_transition"();
CREATE FUNCTION public."source_observation_require_open_batch"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  -- Match the lock order used by the INSERT policy: admission before batch.
  -- RLS WITH CHECK is evaluated after this BEFORE trigger.
  IF NOT public.source_active_admission_matches(NEW.tenant_id,NEW.workspace_id,NEW.source_binding_id,NEW.scan_job_id) THEN
    RAISE EXCEPTION 'source admission unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.source_observation_batches b
    WHERE b.tenant_id=NEW.tenant_id AND b.workspace_id=NEW.workspace_id
      AND b.source_binding_id=NEW.source_binding_id AND b.scan_job_id=NEW.scan_job_id
      AND b.provider_key=NEW.provider_key AND b.observed_at=NEW.observed_at AND NOT b.sealed FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'open source observation batch required' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_observation_require_open_batch BEFORE INSERT ON "source_observation_inbox"
  FOR EACH ROW EXECUTE FUNCTION public."source_observation_require_open_batch"();
-- Candidate per-item receipt. Roles and end-to-end completion authority are
-- deliberately not provisioned by this migration.
CREATE TABLE "source_observation_projections" (
  "id" UUID NOT NULL PRIMARY KEY,
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL,
  "scan_job_id" UUID NOT NULL,
  "provider_key" TEXT NOT NULL,
  "external_id" TEXT NOT NULL,
  "source_item_id" UUID NOT NULL,
  "feed_item_id" UUID NOT NULL,
  "context_digest" TEXT NOT NULL CHECK ("context_digest" ~ '^[0-9a-f]{64}$'),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX "source_observation_projection_scope_key" ON "source_observation_projections"
  ("tenant_id","workspace_id","source_binding_id","scan_job_id","provider_key","external_id");
ALTER TABLE "source_observation_projections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_observation_projections" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "source_observation_projections"
  USING (public.social_monitor_rls_workspace_match("tenant_id","workspace_id"))
  WITH CHECK (public.social_monitor_rls_workspace_match("tenant_id","workspace_id"));
CREATE POLICY "source_scope" ON "source_observation_projections" AS RESTRICTIVE
  USING (public.source_projection_scope_matches("tenant_id","workspace_id","source_binding_id","provider_key") AND EXISTS (SELECT 1 FROM "source_observation_batches" b
    WHERE b.tenant_id="source_observation_projections".tenant_id AND b.workspace_id="source_observation_projections".workspace_id
      AND b.source_binding_id="source_observation_projections".source_binding_id AND b.scan_job_id="source_observation_projections".scan_job_id
      AND b.provider_key="source_observation_projections".provider_key AND b.sealed))
  WITH CHECK (public.source_projection_scope_matches("tenant_id","workspace_id","source_binding_id","provider_key") AND EXISTS (SELECT 1 FROM "source_observation_batches" b
    JOIN "source_observation_inbox" i ON i.tenant_id=b.tenant_id AND i.workspace_id=b.workspace_id
      AND i.source_binding_id=b.source_binding_id AND i.scan_job_id=b.scan_job_id AND i.provider_key=b.provider_key
    WHERE b.tenant_id="source_observation_projections".tenant_id AND b.workspace_id="source_observation_projections".workspace_id
      AND b.source_binding_id="source_observation_projections".source_binding_id AND b.scan_job_id="source_observation_projections".scan_job_id
      AND b.provider_key="source_observation_projections".provider_key AND b.sealed
      AND i.external_id="source_observation_projections".external_id));
CREATE POLICY "no_update" ON "source_observation_projections" AS RESTRICTIVE FOR UPDATE USING (false) WITH CHECK (false);
CREATE POLICY "no_delete" ON "source_observation_projections" AS RESTRICTIVE FOR DELETE USING (false);
CREATE FUNCTION public."source_observation_projection_validate"()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.source_items s JOIN public.feed_items f ON f.tenant_id=s.tenant_id
    AND f.workspace_id=s.workspace_id AND f.source_item_id=s.id AND f.provider_key=s.provider_key
    JOIN public.source_bindings b ON b.id=NEW.source_binding_id AND b.tenant_id=NEW.tenant_id AND b.workspace_id=NEW.workspace_id
  WHERE s.id=NEW.source_item_id AND f.id=NEW.feed_item_id AND s.tenant_id=NEW.tenant_id
    AND s.workspace_id=NEW.workspace_id AND s.provider_key=NEW.provider_key AND f.interest_id=b.interest_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'staged projection identity mismatch' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER source_observation_projection_validate BEFORE INSERT ON "source_observation_projections"
  FOR EACH ROW EXECUTE FUNCTION public."source_observation_projection_validate"();
-- Recovery exposes only the query fields needed for feed provenance, never
-- provider parameters or a whole outbox payload. The immutable staged digest
-- is checked by the caller before any projection is written.
CREATE FUNCTION public."source_projection_recover_context"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_job UUID,p_provider TEXT)
RETURNS TABLE(interest_id UUID,query_mode TEXT,source_query TEXT,interest_query_snapshot TEXT)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF public.social_monitor_rls_workspace_match(p_tenant,p_workspace) IS DISTINCT FROM TRUE
      OR public.source_projection_scope_matches(p_tenant,p_workspace,p_binding,p_provider) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'source projection authority denied' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT b.interest_id, o.payload->'sourceQuery'->>'mode',
      o.payload->'sourceQuery'->>'query', o.payload->>'interestQuerySnapshot'
    FROM public.source_observation_batches staged
    JOIN public.scan_jobs job ON job.id=staged.scan_job_id AND job.tenant_id=staged.tenant_id
      AND job.workspace_id=staged.workspace_id AND job.source_binding_id=staged.source_binding_id
    JOIN public.outbox_events o ON o.id=job.id AND o.tenant_id=job.tenant_id AND o.workspace_id=job.workspace_id
    JOIN public.source_bindings b ON b.id=job.source_binding_id AND b.tenant_id=job.tenant_id AND b.workspace_id=job.workspace_id
    WHERE staged.tenant_id=p_tenant AND staged.workspace_id=p_workspace AND staged.source_binding_id=p_binding
      AND staged.scan_job_id=p_job AND staged.provider_key=p_provider AND staged.sealed
      AND staged.projection_context_digest IS NOT NULL
      AND o.message_kind='COMMAND' AND o.event_type='ingestion.scan.execute' AND o.schema_version=1 AND o.status='PUBLISHED'
      AND jsonb_typeof(o.payload)='object' AND jsonb_typeof(o.payload->'sourceQuery')='object'
      AND jsonb_typeof(o.payload->'tenantId')='string' AND jsonb_typeof(o.payload->'workspaceId')='string'
      AND jsonb_typeof(o.payload->'scanJobId')='string' AND jsonb_typeof(o.payload->'sourceBindingId')='string'
      AND jsonb_typeof(o.payload->'scanPolicyId')='string' AND jsonb_typeof(o.payload->'interestId')='string'
      AND jsonb_typeof(o.payload->'providerKey')='string'
      AND jsonb_typeof(o.payload->'sourceQuery'->'mode')='string'
      AND jsonb_typeof(o.payload->'sourceQuery'->'query')='string'
      AND o.payload->'sourceQuery'->>'mode' IN ('search','listing','account_feed','thread','url')
      AND (NOT (o.payload ? 'interestQuerySnapshot') OR jsonb_typeof(o.payload->'interestQuerySnapshot')='string')
      AND o.payload->>'tenantId'=p_tenant::text AND o.payload->>'workspaceId'=p_workspace::text
      AND o.payload->>'scanJobId'=p_job::text AND o.payload->>'sourceBindingId'=p_binding::text
      AND o.payload->>'scanPolicyId'=job.scan_policy_id::text AND o.payload->>'interestId'=b.interest_id::text
      AND o.payload->>'providerKey'=p_provider
    FOR SHARE OF o,job;
END;
$$;
REVOKE ALL ON FUNCTION public."source_projection_recover_context"(UUID,UUID,UUID,UUID,TEXT) FROM PUBLIC;
-- Scope both shared canonical tables for mapped source logins. Legacy unmapped
-- readers retain their existing tenant policy; an unmapped member of a source
-- role is denied rather than inheriting that role's table grants unscoped.
CREATE FUNCTION public."source_scoped_shared_row_allowed"(
  p_tenant UUID,p_workspace UUID,p_binding UUID,p_provider TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE mapped_purpose TEXT; bound_job UUID; bound_admission UUID;
BEGIN
  SELECT s.purpose,s.bound_scan_job_id,s.bound_admission_id INTO mapped_purpose,bound_job,bound_admission FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user;
  IF NOT FOUND THEN
    -- A retired name remains reserved even if its original OID was dropped.
    -- A changed name or recreated OID must not create an unrestricted legacy role.
    IF EXISTS (SELECT 1 FROM public.source_scan_role_scopes s WHERE s.role_name=session_user OR
        s.role_oid=(SELECT oid::bigint FROM pg_catalog.pg_roles WHERE rolname=session_user)) THEN RETURN false; END IF;
    RETURN NOT EXISTS (SELECT 1 FROM public.source_scan_role_scopes s
      JOIN pg_catalog.pg_roles r ON r.oid::bigint=s.role_oid OR r.rolname=s.role_name
      WHERE pg_catalog.pg_has_role(session_user,r.oid,'MEMBER'));
  END IF;
  IF mapped_purpose='scan' THEN
    IF NOT public.source_scan_scope_matches(p_tenant,p_workspace,p_binding,p_provider) THEN RETURN false; END IF;
    IF bound_job IS NULL THEN RETURN true; END IF;
    PERFORM 1 FROM public.source_scan_admissions a
      WHERE a.tenant_id=p_tenant AND a.workspace_id=p_workspace AND a.source_binding_id=p_binding
        AND a.provider_key=p_provider AND a.scan_job_id=bound_job AND a.id=bound_admission FOR SHARE OF a;
    RETURN FOUND;
  END IF;
  IF mapped_purpose='project' THEN
    RETURN public.source_projection_scope_matches(p_tenant,p_workspace,p_binding,p_provider);
  END IF;
  RETURN false;
END;
$$;
-- The policy must also evaluate for existing unmapped tenant readers. The
-- function discloses only whether the calling session may access its own row.
GRANT EXECUTE ON FUNCTION public."source_scoped_shared_row_allowed"(UUID,UUID,UUID,TEXT) TO PUBLIC;
CREATE POLICY "source_role_scope" ON "source_items" AS RESTRICTIVE
  USING (public.source_scoped_shared_row_allowed("tenant_id","workspace_id","source_binding_id","provider_key"))
  WITH CHECK (public.source_scoped_shared_row_allowed("tenant_id","workspace_id","source_binding_id","provider_key"));
CREATE POLICY "source_role_scope" ON "feed_items" AS RESTRICTIVE
  USING (public.source_scoped_shared_row_allowed("tenant_id","workspace_id","source_binding_id","provider_key"))
  WITH CHECK (public.source_scoped_shared_row_allowed("tenant_id","workspace_id","source_binding_id","provider_key"));
COMMIT;
