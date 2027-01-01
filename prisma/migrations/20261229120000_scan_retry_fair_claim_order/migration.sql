-- @social-monitor-forward-migration
-- Nullable expansion is compatible with existing readers. Deploy the column
-- before a consumer uses it. ALTER TABLE briefly requires an exclusive lock.
BEGIN;
SET LOCAL ROLE "social_monitor_public_schema_owner";
SET LOCAL search_path = public, pg_catalog;
ALTER TABLE public."scan_failure_queue_entries"
  ADD COLUMN "last_claimed_at" TIMESTAMPTZ(6);
CREATE INDEX "scan_retry_lane_pending_idx" ON public."scan_failure_queue_entries"
  ("tenant_id", "workspace_id", "source_binding_id", "status", "created_at");

-- Service history belongs to a lane, not to an individual delivery: an ack
-- deletes the delivery and must not erase the source's most recent turn.
CREATE TABLE "scan_retry_lane_service" (
  "tenant_id" UUID NOT NULL, "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL, "last_served" TIMESTAMPTZ(6),
  PRIMARY KEY ("tenant_id", "workspace_id", "source_binding_id")
);
ALTER TABLE "scan_retry_lane_service" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "scan_retry_lane_service" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "scan_retry_lane_service" FOR SELECT
  USING (current_user = 'social_monitor_public_schema_owner' OR
    public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"));
CREATE POLICY "lane_owner_access" ON public."scan_retry_lane_service" FOR ALL
  USING (current_user = 'social_monitor_public_schema_owner')
  WITH CHECK (current_user = 'social_monitor_public_schema_owner');
CREATE POLICY "lane_claim_update" ON public."scan_retry_lane_service" FOR UPDATE
  USING (current_user = 'social_monitor_public_schema_owner' OR public.social_monitor_rls_system_access())
  WITH CHECK (current_user = 'social_monitor_public_schema_owner' OR public.social_monitor_rls_system_access());
DO $lane_grants$
BEGIN
  -- The queue claimant uses the system capability, not the API login. Some
  -- migration-only databases omit roles entirely; cutover must verify grants.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'social_monitor_tenant_system_runtime') THEN
    GRANT SELECT, UPDATE ("last_served") ON public."scan_retry_lane_service" TO "social_monitor_tenant_system_runtime";
  END IF;
END;
$lane_grants$;

-- Block concurrent enqueue/claim until existing lanes and the trigger agree.
-- Production use needs a separately qualified lock duration and rollout.
LOCK TABLE public."scan_failure_queue_entries" IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO public."scan_retry_lane_service" ("tenant_id", "workspace_id", "source_binding_id", "last_served")
SELECT "tenant_id", "workspace_id", "source_binding_id", MAX("last_claimed_at")
FROM public."scan_failure_queue_entries" WHERE "status" = 'RETRY_ENQUEUED'
GROUP BY "tenant_id", "workspace_id", "source_binding_id";

CREATE FUNCTION public."scan_retry_record_lane_service"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public."scan_retry_lane_service" ("tenant_id", "workspace_id", "source_binding_id", "last_served")
  VALUES (NEW."tenant_id", NEW."workspace_id", NEW."source_binding_id", NEW."last_claimed_at")
  ON CONFLICT ("tenant_id", "workspace_id", "source_binding_id") DO UPDATE
    SET "last_served" = GREATEST(public."scan_retry_lane_service"."last_served", EXCLUDED."last_served")
    WHERE EXCLUDED."last_served" IS NOT NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public."scan_retry_record_lane_service"() FROM PUBLIC;
CREATE TRIGGER "scan_retry_record_lane_service"
  AFTER INSERT OR UPDATE OF "last_claimed_at" ON public."scan_failure_queue_entries"
  FOR EACH ROW
  EXECUTE FUNCTION public."scan_retry_record_lane_service"();
COMMIT;
