-- @social-monitor-forward-migration
-- Lock risk: ALTER TABLE takes an exclusive lock; schedule the coordinated drain.
-- Nullable JSONB is additive and keeps older ingestion workers compatible.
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
