-- @social-monitor-forward-migration
-- Nullable expansion is compatible with existing readers. Deploy the column
-- before a consumer uses it. ALTER TABLE briefly requires an exclusive lock.
BEGIN;
SET LOCAL ROLE "social_monitor_public_schema_owner";
ALTER TABLE public."scan_failure_queue_entries"
  ADD COLUMN "last_claimed_at" TIMESTAMPTZ(6);

-- Service history belongs to a lane, not to an individual delivery: an ack
-- deletes the delivery and must not erase the source's most recent turn.
CREATE TABLE public."scan_retry_lane_service" (
  "tenant_id" UUID NOT NULL, "workspace_id" UUID NOT NULL,
  "source_binding_id" UUID NOT NULL, "last_served" TIMESTAMPTZ(6) NOT NULL,
  PRIMARY KEY ("tenant_id", "workspace_id", "source_binding_id")
);
ALTER TABLE public."scan_retry_lane_service" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."scan_retry_lane_service" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON public."scan_retry_lane_service"
  USING (current_user = 'social_monitor_public_schema_owner' OR
    public.social_monitor_rls_workspace_match("tenant_id", "workspace_id"))
  WITH CHECK (current_user = 'social_monitor_public_schema_owner');
GRANT SELECT ON public."scan_retry_lane_service" TO "social_monitor_app";

CREATE FUNCTION public."scan_retry_record_lane_service"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public."scan_retry_lane_service" ("tenant_id", "workspace_id", "source_binding_id", "last_served")
  VALUES (NEW."tenant_id", NEW."workspace_id", NEW."source_binding_id", NEW."last_claimed_at")
  ON CONFLICT ("tenant_id", "workspace_id", "source_binding_id") DO UPDATE
    SET "last_served" = GREATEST(public."scan_retry_lane_service"."last_served", EXCLUDED."last_served");
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public."scan_retry_record_lane_service"() FROM PUBLIC;
CREATE TRIGGER "scan_retry_record_lane_service"
  AFTER UPDATE OF "last_claimed_at" ON public."scan_failure_queue_entries"
  FOR EACH ROW WHEN (NEW."last_claimed_at" IS NOT NULL AND NEW."last_claimed_at" IS DISTINCT FROM OLD."last_claimed_at")
  EXECUTE FUNCTION public."scan_retry_record_lane_service"();
COMMIT;
