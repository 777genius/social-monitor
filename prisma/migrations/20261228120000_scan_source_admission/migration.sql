-- @social-monitor-forward-migration
-- Candidate only. Drain and physically fence all old writers before cutover;
-- old binaries do not acquire this admission. No expiry authorizes its removal.
BEGIN;
SET LOCAL ROLE "social_monitor_public_schema_owner";
SET LOCAL search_path = public, pg_catalog;
CREATE TABLE "source_scan_role_scopes" (
  "role_oid" BIGINT NOT NULL,
  "role_name" TEXT NOT NULL,
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "source_scan_role_scopes_pkey" PRIMARY KEY ("role_oid")
);
CREATE UNIQUE INDEX "source_scan_role_scopes_role_name_key" ON "source_scan_role_scopes" ("role_name");
CREATE UNIQUE INDEX "source_scan_role_scope_key"
  ON "source_scan_role_scopes" ("tenant_id", "workspace_id", "source_binding_id");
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
CREATE FUNCTION public."source_scan_scope_matches"(p_tenant UUID, p_workspace UUID, p_binding UUID)
RETURNS BOOLEAN LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.source_scan_role_scopes s
    JOIN pg_catalog.pg_roles r ON r.oid::BIGINT=s.role_oid AND r.rolname=s.role_name
    WHERE r.rolname=session_user AND s.tenant_id=p_tenant AND s.workspace_id=p_workspace
      AND s.source_binding_id=p_binding AND s.active FOR SHARE OF s;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public."source_scan_scope_matches"(UUID, UUID, UUID) FROM PUBLIC;

CREATE TABLE "source_scan_admissions" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL,
  "scan_job_id" UUID NOT NULL,
  "acquired_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "source_scan_admissions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "source_scan_admission_scope_key"
  ON "source_scan_admissions" ("tenant_id", "workspace_id", "source_binding_id");
CREATE UNIQUE INDEX "source_scan_admission_job_key"
  ON "source_scan_admissions" ("tenant_id", "workspace_id", "scan_job_id");
ALTER TABLE "source_scan_admissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_scan_admissions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "source_scan_admissions"
  USING (public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"))
  WITH CHECK (public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"));
CREATE POLICY "source_scope" ON "source_scan_admissions" AS RESTRICTIVE
  USING (public.source_scan_scope_matches("tenant_id", "workspace_id", "source_binding_id"))
  WITH CHECK (public.source_scan_scope_matches("tenant_id", "workspace_id", "source_binding_id"));

-- A job lease is usable only through its own source admission. The caller must
-- insert admission first and delete the job lease before deleting admission.
ALTER TABLE "scan_leases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scan_leases" FORCE ROW LEVEL SECURITY;
CREATE POLICY "source_scope" ON "scan_leases" AS RESTRICTIVE
  USING (EXISTS (SELECT 1 FROM "source_scan_admissions" AS a
    WHERE a."tenant_id"="scan_leases"."tenant_id" AND a."workspace_id"="scan_leases"."workspace_id"
      AND a."scan_job_id"="scan_leases"."scan_job_id"))
  WITH CHECK (EXISTS (SELECT 1 FROM "source_scan_admissions" AS a
    WHERE a."tenant_id"="scan_leases"."tenant_id" AND a."workspace_id"="scan_leases"."workspace_id"
      AND a."scan_job_id"="scan_leases"."scan_job_id"));
COMMIT;
