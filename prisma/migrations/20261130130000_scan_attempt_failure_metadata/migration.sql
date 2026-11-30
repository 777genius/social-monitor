-- @social-monitor-forward-migration
-- Lock risk: ALTER TABLE takes an exclusive lock; drain old ingestion workers before rollout.
-- The CHECK intentionally rejects legacy writes that move a metadata-bearing FAILED
-- attempt to RUNNING/SUCCEEDED without clearing failure_metadata. New writers use
-- Prisma.DbNull; old writers fail closed until the coordinated drain is complete.
BEGIN;
SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
SET LOCAL ROLE "social_monitor_public_schema_owner";

ALTER TABLE public."scan_attempts"
  ADD COLUMN "failure_metadata" JSONB,
  ADD CONSTRAINT "scan_attempt_failure_metadata_object"
    CHECK (
      "failure_metadata" IS NULL OR
      (jsonb_typeof("failure_metadata") = 'object' AND "status" = 'FAILED')
    );

COMMIT;
