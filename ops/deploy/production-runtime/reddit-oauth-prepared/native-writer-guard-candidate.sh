#!/usr/bin/env bash
# Versioned candidate: retains the exact native fence and admits only the three pinned OAuth receipt triggers.
# Call only after the native lock, per-attempt role closure and container removal.
reddit_oauth_native_writer_sql() {
  [[ $# == 0 ]] || return 1
  local sql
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
), receipt_inventory AS (
 SELECT
 (SELECT encode(sha256(convert_to(COALESCE(jsonb_agg(jsonb_build_object(
   'name',c.relname,'kind',c.relkind,'rls',c.relrowsecurity,'force',c.relforcerowsecurity,'owner',o.rolname,
   'partition',c.relispartition,'persistence',c.relpersistence,'replica_identity',c.relreplident,
   'triggers',(SELECT COALESCE(jsonb_agg(jsonb_build_array(t.tgname,t.tgenabled,pg_get_triggerdef(t.oid,true)) ORDER BY t.tgname),'[]'::jsonb)
     FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal),
   'rules',(SELECT COALESCE(jsonb_agg(jsonb_build_array(r.rulename,pg_get_ruledef(r.oid,true)) ORDER BY r.rulename),'[]'::jsonb)
     FROM pg_rewrite r WHERE r.ev_class=c.oid),
   'columns',(SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
     COALESCE(pg_get_expr(d.adbin,d.adrelid),''),a.attidentity,a.attgenerated,
     (SELECT COALESCE(jsonb_agg(jsonb_build_array(COALESCE(ar.rolname,'PUBLIC'),ax.privilege_type,ax.is_grantable)
       ORDER BY COALESCE(ar.rolname,'PUBLIC'),ax.privilege_type),'[]'::jsonb)
       FROM aclexplode(a.attacl) ax LEFT JOIN pg_roles ar ON ar.oid=ax.grantee)) ORDER BY a.attnum)
     FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
     WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
   'constraints',(SELECT COALESCE(jsonb_agg(jsonb_build_array(k.conname,pg_get_constraintdef(k.oid,true)) ORDER BY k.conname),'[]'::jsonb)
     FROM pg_constraint k WHERE k.conrelid=c.oid),
   'acl',(SELECT COALESCE(jsonb_agg(jsonb_build_array(COALESCE(r.rolname,'PUBLIC'),x.privilege_type,x.is_grantable)
     ORDER BY COALESCE(r.rolname,'PUBLIC'),x.privilege_type),'[]'::jsonb)
     FROM aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) x LEFT JOIN pg_roles r ON r.oid=x.grantee)
 ) ORDER BY c.relname)::text,'[]'),'UTF8')),'hex') FROM pg_class c
 JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles o ON o.oid=c.relowner
 WHERE n.nspname='social_monitor_oauth_receipt' AND c.relkind IN ('r','p','v','m','f','S')) AS tables_sha,
 (SELECT encode(sha256(convert_to(COALESCE(jsonb_agg(jsonb_build_object(
   'name',p.proname,'args',oidvectortypes(p.proargtypes),'return',format_type(p.prorettype,NULL),'owner',o.rolname,
   'lang',l.lanname,'security_definer',p.prosecdef,'volatility',p.provolatile,'strict',p.proisstrict,
   'parallel',p.proparallel,'kind',p.prokind,'leakproof',p.proleakproof,'retset',p.proretset,
   'argnames',p.proargnames,'argdefaults',p.pronargdefaults,'defaults_expr',pg_get_expr(p.proargdefaults,0),
   'variadic',p.provariadic::text,'support',p.prosupport::text,'config',p.proconfig,'body_sha',encode(sha256(convert_to(p.prosrc,'UTF8')),'hex'),
   'acl',(SELECT COALESCE(jsonb_agg(jsonb_build_array(COALESCE(r.rolname,'PUBLIC'),x.privilege_type,x.is_grantable)
     ORDER BY COALESCE(r.rolname,'PUBLIC'),x.privilege_type),'[]'::jsonb)
     FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x LEFT JOIN pg_roles r ON r.oid=x.grantee)
 ) ORDER BY p.proname,oidvectortypes(p.proargtypes))::text,'[]'),'UTF8')),'hex') FROM pg_proc p
 JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles o ON o.oid=p.proowner JOIN pg_language l ON l.oid=p.prolang
 WHERE n.nspname='social_monitor_oauth_receipt') AS functions_sha,
 (SELECT encode(sha256(convert_to(jsonb_build_object('owner',o.rolname,'acl',
   (SELECT COALESCE(jsonb_agg(jsonb_build_array(COALESCE(r.rolname,'PUBLIC'),x.privilege_type,x.is_grantable)
     ORDER BY COALESCE(r.rolname,'PUBLIC'),x.privilege_type),'[]'::jsonb)
     FROM aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) x LEFT JOIN pg_roles r ON r.oid=x.grantee))::text,'UTF8')),'hex')
   FROM pg_namespace n JOIN pg_roles o ON o.oid=n.nspowner WHERE n.nspname='social_monitor_oauth_receipt') AS schema_sha
), checks AS (
 SELECT (SELECT count(*)=1 FROM guard) AND (SELECT count(*)=2 FROM tables)
 AND (SELECT count(*)=1 FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
   JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class ix ON ix.oid=i.indexrelid
   JOIN pg_am am ON am.oid=ix.relam
   WHERE n.nspname='public' AND t.relname='source_items' AND am.amname='btree'
     AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
     AND i.indnkeyatts=4 AND i.indnatts=4 AND i.indpred IS NULL AND i.indexprs IS NULL
     AND i.indkey[0]=(SELECT attnum FROM pg_attribute WHERE attrelid=t.oid AND attname='tenant_id' AND attnotnull)
     AND i.indkey[1]=(SELECT attnum FROM pg_attribute WHERE attrelid=t.oid AND attname='workspace_id' AND attnotnull)
     AND i.indkey[2]=(SELECT attnum FROM pg_attribute WHERE attrelid=t.oid AND attname='provider_key' AND attnotnull)
     AND i.indkey[3]=(SELECT attnum FROM pg_attribute WHERE attrelid=t.oid AND attname='provider_item_id' AND attnotnull)
     AND (SELECT count(*)=4 FROM generate_series(0,3) pos
       JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=i.indkey[pos]
       JOIN pg_opclass oc ON oc.oid=i.indclass[pos]
       WHERE i.indcollation[pos]=a.attcollation AND oc.opcmethod=am.oid
         AND oc.opcintype=a.atttypid AND oc.opcdefault))
 AND (SELECT count(*)=4 FROM pg_trigger t JOIN tables c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal
   AND t.tgfoid=(SELECT oid FROM guard) AND t.tgenabled='A' AND encode(t.tgargs,'hex')='34363338383300'
   AND ((t.tgname='social_monitor_current_source_rows' AND t.tgtype=31)
        OR (t.tgname='social_monitor_current_source_truncate' AND t.tgtype=34)))
 AND (SELECT count(*)=6 FROM pg_trigger t JOIN tables c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal)
 AND (SELECT count(*)=3 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
   JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid
   JOIN pg_namespace pn ON pn.oid=p.pronamespace JOIN pg_roles o ON o.oid=p.proowner
   WHERE n.nspname='public' AND c.relname IN ('source_items','feed_items','feed_signal_baseline_samples')
     AND c.relkind='r' AND NOT c.relispartition AND t.tgname='social_monitor_oauth_effect'
     AND t.tgenabled='A' AND t.tgtype=29 AND NOT t.tgisinternal AND t.tgnargs=0 AND t.tgqual IS NULL
     AND pn.nspname='social_monitor_oauth_receipt' AND p.proname='capture' AND p.prosecdef
     AND p.proconfig @> ARRAY['search_path=pg_catalog','TimeZone=UTC']::text[] AND cardinality(p.proconfig)=2
     AND o.rolname='social_monitor_oauth_receipt_owner' AND NOT o.rolcanlogin AND NOT o.rolsuper
     AND NOT o.rolcreaterole AND NOT o.rolcreatedb AND NOT o.rolreplication AND NOT o.rolinherit AND NOT o.rolbypassrls
     AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=o.oid OR m.roleid=o.oid)
     AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='01899b7032a534a9e53190544745d48d58e1d00a102f461c1ec66c470c7bb56b')
 AND (SELECT count(*)=1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='public' AND c.relname='feed_signal_baseline_samples' AND NOT t.tgisinternal)
 AND (SELECT CASE current_setting('server_version_num')::int / 10000
   WHEN 18 THEN tables_sha='c560f2d3a5bbb964a49e08c49bcc75fec2f4c17509cecb553131090aebebae89'
   ELSE false END AND functions_sha='b3d9e1b4ec6dd9b4fd9e20d8c16afd2efa03e46bcb3ab783e788b6fa6cd973f9'
   AND schema_sha='6c5d43bd6bf15bd97c5feb2028bb07a41bc1a548fac42688ccbec5d75a37ba09' FROM receipt_inventory)
 AND (SELECT count(*)=1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles o ON o.oid=c.relowner
   WHERE n.nspname='public' AND c.relname='feed_signal_baseline_samples' AND c.relkind='r' AND NOT c.relispartition
   AND o.oid<>463883 AND NOT o.rolcanlogin AND NOT o.rolsuper AND NOT o.rolcreaterole AND NOT o.rolbypassrls
   AND NOT has_table_privilege(463883,c.oid,'TRIGGER') AND NOT has_table_privilege(463883,c.oid,'TRUNCATE')) AS valid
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
  printf '%s' "$sql"
}
reddit_oauth_native_writer_verify() {
  [[ $# == 0 ]] || return 1
  declare -F psql_data >/dev/null || return 1
  local sql result
  sql=$(reddit_oauth_native_writer_sql) || return 1
  result=$(psql_data "$sql") || return 1
  [[ $result == verified ]] || return 1
  printf verified
}
