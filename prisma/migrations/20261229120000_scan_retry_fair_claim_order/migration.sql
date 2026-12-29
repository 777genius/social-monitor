-- @social-monitor-forward-migration
-- Nullable expansion is compatible with existing readers. Deploy the column
-- before a consumer uses it. ALTER TABLE briefly requires an exclusive lock.
BEGIN;
SET LOCAL ROLE "social_monitor_public_schema_owner";
ALTER TABLE public."scan_failure_queue_entries"
  ADD COLUMN "last_claimed_at" TIMESTAMPTZ(6);
COMMIT;
