#!/usr/bin/env bash
# Read-only production identity check for the existing source/feed writer fence.
# Call only after the native lock, per-attempt role closure and container removal.
reddit_native_writer_verify() {
  [[ $# == 0 ]] || return 1
  declare -F psql_data >/dev/null || return 1
  local sql result
  sql=$(cat <<'SQL'
WITH guard AS (
 SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public' AND p.proname='social_monitor_current_source_guard' AND p.pronargs=0
   AND encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex')='7df095fe0eb11f4a07c47ee51856b2880caa55ec681b5c4d1cc4622fdbbb5142'
   AND p.proowner='social_monitor_public_schema_owner'::regrole AND NOT p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
), tables AS (
 SELECT c.oid,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND ((c.relname='source_items' AND c.oid=21812) OR (c.relname='feed_items' AND c.oid=21999))
   AND c.relowner='social_monitor_public_schema_owner'::regrole AND c.relrowsecurity AND c.relforcerowsecurity
), checks AS (
 SELECT (SELECT count(*)=1 FROM guard) AND (SELECT count(*)=2 FROM tables)
 AND (SELECT count(*)=4 FROM pg_trigger t JOIN tables c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal
   AND t.tgfoid=(SELECT oid FROM guard) AND t.tgenabled='A' AND encode(t.tgargs,'hex')='34363338383300'
   AND ((t.tgname='social_monitor_current_source_rows' AND t.tgtype=31)
        OR (t.tgname='social_monitor_current_source_truncate' AND t.tgtype=34)))
 AND (SELECT count(*)=4 FROM pg_trigger t JOIN tables c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal) AS valid
)
SELECT CASE WHEN current_database()='social_monitor'
 AND (SELECT system_identifier::text FROM pg_control_system())='7688442011877063482'
 AND EXISTS (SELECT 1 FROM pg_database WHERE datname='social_monitor' AND oid=21368)
 AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname='social_monitor_collection_v2' AND oid=463883
   AND NOT rolcanlogin AND rolvaliduntil<=now() AND NOT rolsuper AND NOT rolinherit AND NOT rolcreaterole
   AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls)
 AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=463883 OR roleid=463883)
 AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename='social_monitor_collection_v2' OR usesysid=463883)
 AND NOT has_schema_privilege(463883,'public','CREATE')
 AND NOT has_parameter_privilege(463883,'session_replication_role','SET')
 AND (SELECT count(*)=1 FROM public.source_bindings b JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id
   WHERE b.tenant_id='00000000-0000-7000-8000-000000006101' AND b.workspace_id='00000000-0000-7000-8000-000000006102'
     AND b.status='ENABLED' AND b.deleted_at IS NULL AND c.provider_key='reddit')
 AND EXISTS (SELECT 1 FROM public.source_bindings b JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id
   WHERE b.id='00000000-0000-7000-8000-000000006113' AND b.interest_id='00000000-0000-7000-8000-000000006105'
     AND b.tenant_id='00000000-0000-7000-8000-000000006101' AND b.workspace_id='00000000-0000-7000-8000-000000006102'
     AND b.status='ENABLED' AND b.deleted_at IS NULL AND c.provider_key='reddit')
 AND (SELECT bool_and(has_table_privilege(463883,oid,'INSERT') AND NOT has_table_privilege(463883,oid,'DELETE')
   AND NOT has_table_privilege(463883,oid,'TRUNCATE') AND NOT has_table_privilege(463883,oid,'TRIGGER')) FROM tables)
 AND (SELECT valid FROM checks)
 THEN 'verified' ELSE 'refused' END;
SQL
) || return 1
  result=$(psql_data "$sql") || return 1
  [[ $result == verified ]] || return 1
  printf verified
}
