-- @social-monitor-forward-migration
-- Apply after 20261130130000 while the existing release gate holds old writers.
-- App rollback keeps this compatible schema; no historical migration is rewritten.
BEGIN;
SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
SET LOCAL ROLE "social_monitor_public_schema_owner";
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.clear_legacy_scan_attempt_failure_metadata()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  -- Legacy writers omit the new column. Clear only inherited diagnostics when
  -- leaving FAILED; newly supplied invalid metadata still reaches the CHECK.
  IF OLD.status = 'FAILED' AND NEW.status <> 'FAILED'
      AND NEW.failure_metadata IS NOT DISTINCT FROM OLD.failure_metadata THEN
    NEW.failure_metadata := NULL;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.clear_legacy_scan_attempt_failure_metadata() FROM PUBLIC;

CREATE TRIGGER scan_attempt_legacy_failure_metadata
BEFORE UPDATE OF status ON public."scan_attempts"
FOR EACH ROW
EXECUTE FUNCTION public.clear_legacy_scan_attempt_failure_metadata();

-- scan_attempt_failure_metadata_object remains validated and unchanged.
COMMIT;
