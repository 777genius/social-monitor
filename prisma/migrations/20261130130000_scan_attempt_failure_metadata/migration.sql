-- @social-monitor-forward-migration
-- Drain old ingestion workers before rollout. ADD COLUMN and ADD CHECK NOT VALID
-- take a brief ACCESS EXCLUSIVE lock; validate the constraint separately below.
-- The CHECK rejects legacy writes that move a metadata-bearing FAILED attempt to
-- RUNNING/SUCCEEDED without clearing failure_metadata. New writers use Prisma.DbNull.
BEGIN;
SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
SET LOCAL ROLE "social_monitor_public_schema_owner";

ALTER TABLE public."scan_attempts"
  ADD COLUMN "failure_metadata" JSONB,
  ADD CONSTRAINT "scan_attempt_failure_metadata_object"
    CHECK (
      "failure_metadata" IS NULL OR
      (jsonb_typeof("failure_metadata") = 'object' AND "status" = 'FAILED')
    ) NOT VALID;

COMMIT;

-- VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE, allowing ordinary reads and writes.
BEGIN;
SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
SET LOCAL ROLE "social_monitor_public_schema_owner";

ALTER TABLE public."scan_attempts"
  VALIDATE CONSTRAINT "scan_attempt_failure_metadata_object";

COMMIT;
