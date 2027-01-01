# Candidate only. Sourced by a pinned native router after it has revoked and
# terminated the writer and durably closed the DB admission. Never clears UNKNOWN.
# psql_data uses psql -At without -q: command tags precede the single result.
# Accept only the exact command sequence; any extra row or warning fails closed.
reddit_oauth_parse_transaction_output() {
  [[ $# == 2 ]] || return 1
  local prefix=$'BEGIN\nSET\nSET\nSET\nLOCK TABLE\nLOCK TABLE\nLOCK TABLE\nDO\nDO\nCOMMIT\n' result
  [[ $1 == "$prefix"* ]] || return 1
  result=${1#"$prefix"}
  case "$2" in
    seal) [[ $result =~ ^[a-f0-9]{64}$ ]] || return 1 ;;
    verify) [[ $result == verified ]] || return 1 ;;
    *) return 1 ;;
  esac
  printf '%s\n' "$result"
}
# The result row is emitted while locks are held; COMMIT must still be observed.
reddit_oauth_parse_existing_seal_output() {
  [[ $# == 1 ]] || return 1
  local prefix=$'BEGIN\nSET\nSET\nSET\nLOCK TABLE\nLOCK TABLE\nLOCK TABLE\nDO\nDO\n' result
  [[ $1 == "$prefix"* ]] || return 1
  result=${1#"$prefix"}
  [[ $result =~ ^([a-f0-9]{64})$'\n'COMMIT$ ]] || return 1
  printf '%s\n' "${BASH_REMATCH[1]}"
}
# Before a durable completion proof the timer must remain armed, with no queued
# or running service and no fired marker. Stopping it is a later launcher step.
reddit_oauth_watchdog_armed_quiet() {
  [[ $# == 2 && $1 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $2 == "$state/posts-once/$1" && -d $2 && ! -L $2 &&
     ! -e $2/watchdog-fired && ! -L $2/watchdog-fired ]] || return 1
  local unit="social-posts-wd-${1#*-}" timer_state timer_sub service_state service_sub timer_job service_job
  timer_state=$(systemctl show -p ActiveState --value "$unit.timer") || return 1
  timer_sub=$(systemctl show -p SubState --value "$unit.timer") || return 1
  service_state=$(systemctl show -p ActiveState --value "$unit.service") || return 1
  service_sub=$(systemctl show -p SubState --value "$unit.service") || return 1
  timer_job=$(systemctl show -p Job --value "$unit.timer") || return 1
  service_job=$(systemctl show -p Job --value "$unit.service") || return 1
  [[ $timer_state == active && $timer_sub == waiting &&
     $service_state == inactive && $service_sub == dead &&
     ( -z $timer_job || $timer_job == 0 ) && ( -z $service_job || $service_job == 0 ) &&
     ! -e $2/watchdog-fired && ! -L $2/watchdog-fired ]]
}
# A successful COMMIT alone is insufficient: the watchdog and native
# containment must still hold before the durable seal is exposed.
reddit_oauth_emit_checked_seal() {
  [[ $# == 2 && $1 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $2 =~ ^[a-f0-9]{64}$ ]] || return 1
  "$fence" check-lock && role_closed "$1" && container_absent "social-posts-${1,,}" &&
    reddit_oauth_watchdog_armed_quiet "$1" "$state/posts-once/$1" || return 1
  printf '%s\n' "$2"
}
reddit_oauth_receipt_verify() {
  return 1 # Global-lock candidate is not qualified; preserve UNKNOWN.
  [[ $# == 5 && ( $5 == --seal || $5 == --existing ) ]] || return 1
  local attempt=$1 key=$2 plan=$3 manifest=$4 action=$5 ids day tenant workspace interest binding result proof_sql guard_sql atomic_sql parsed
  [[ $attempt =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $key =~ ^[a-f0-9]{64}$ && $plan =~ ^[a-f0-9]{64}$ && $manifest =~ ^[a-f0-9]{64}$ &&
     $manifest == "$reddit_oauth_manifest_sha" && -f $reddit_oauth_manifest && ! -L $reddit_oauth_manifest &&
     $(stat -c '%u:%g:%a:%h' "$reddit_oauth_manifest") == 0:0:600:1 &&
     $(sha256sum "$reddit_oauth_manifest" | cut -d' ' -f1) == "$manifest" ]] || return 1
  "$fence" check-lock && role_closed "$attempt" && container_absent "social-posts-${attempt,,}" &&
    reddit_oauth_watchdog_armed_quiet "$attempt" "$state/posts-once/$attempt" && [[ $(reddit_oauth_native_writer_verify) == verified ]] || return 1
  ids=$(jq -ce --arg key "$key" --arg plan "$plan" '[.partitions[]|select(.key==$key and .planSha256==$plan)]|
    if length==1 and (.[0].selectedIds|length>=1 and length<=100 and all(.[];test("^t3_[a-z0-9]{4,12}$")))
    then .[0].selectedIds else error("partition") end' "$reddit_oauth_manifest") || return 1
  day=$(jq -er --arg key "$key" '.partitions[]|select(.key==$key)|.day' "$reddit_oauth_manifest") || return 1
  read -r tenant workspace interest binding < <(jq -er '.scope|[.tenantId,.workspaceId,.interestId,.sourceBindingId]|join(" ")' "$reddit_oauth_manifest")
  reddit_oauth_closed_day "$day" || return 1
  [[ $tenant =~ ^[a-f0-9-]{36}$ && $workspace =~ ^[a-f0-9-]{36}$ &&
     $interest =~ ^[a-f0-9-]{36}$ && $binding =~ ^[a-f0-9-]{36}$ ]] || return 1
  proof_sql="WITH chosen AS (SELECT array_agg('reddit:'||v ORDER BY v COLLATE \"C\") AS ids FROM jsonb_array_elements_text('$ids'::jsonb) v)
    SELECT CASE WHEN EXISTS (SELECT 1 FROM social_monitor_oauth_receipt.admissions a
      JOIN social_monitor_oauth_receipt.commits c USING(attempt_id)
      JOIN social_monitor_oauth_receipt.active_writer w ON w.writer_oid=a.writer_oid
      CROSS JOIN chosen x WHERE a.attempt_id='$attempt' AND a.partition_key='$key' AND a.plan_sha256='$plan'
      AND a.manifest_sha256='$manifest' AND a.day='$day'::date AND a.tenant_id='$tenant'::uuid
      AND a.workspace_id='$workspace'::uuid AND a.interest_id='$interest'::uuid AND a.binding_id='$binding'::uuid
      AND w.attempt_id IS NULL AND a.selected_ids=x.ids
      AND (SELECT count(*) FROM pg_trigger t JOIN pg_class cl ON cl.oid=t.tgrelid JOIN pg_namespace n ON n.oid=cl.relnamespace
        JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace JOIN pg_roles o ON o.oid=p.proowner
        WHERE n.nspname='public' AND cl.relname IN ('source_items','feed_items','feed_signal_baseline_samples')
        AND cl.relkind='r' AND NOT cl.relispartition AND t.tgname='social_monitor_oauth_effect' AND t.tgenabled='A'
        AND t.tgtype=29 AND NOT t.tgisinternal AND t.tgnargs=0 AND t.tgqual IS NULL
        AND pn.nspname='social_monitor_oauth_receipt' AND p.proname='capture' AND p.prosecdef
        AND p.proconfig @> ARRAY['search_path=pg_catalog','TimeZone=UTC']::text[] AND cardinality(p.proconfig)=2
        AND o.rolname='social_monitor_oauth_receipt_owner' AND NOT o.rolcanlogin AND NOT o.rolsuper
        AND NOT o.rolcreaterole AND NOT o.rolbypassrls
        AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='01899b7032a534a9e53190544745d48d58e1d00a102f461c1ec66c470c7bb56b')=3
      AND NOT EXISTS (SELECT 1 FROM unnest(x.ids) selected(id) WHERE NOT EXISTS (SELECT 1 FROM source_items s
        JOIN feed_items f ON f.source_item_id=s.id AND f.tenant_id=s.tenant_id AND f.workspace_id=s.workspace_id
        WHERE s.provider_item_id=selected.id AND s.tenant_id=a.tenant_id AND s.workspace_id=a.workspace_id
        AND s.source_binding_id=a.binding_id AND s.provider_key='reddit' AND f.interest_id=a.interest_id
        AND f.source_binding_id=a.binding_id AND f.provider_key='reddit' AND f.status='VISIBLE'
        AND s.published_at >= (a.day::timestamp AT TIME ZONE 'UTC')
        AND s.published_at < ((a.day+1)::timestamp AT TIME ZONE 'UTC')))
      AND c.selected=cardinality(x.ids) AND c.already_present+c.projected=c.selected AND c.inserted+c.repaired=c.projected
      AND c.baseline=c.projected AND NOT EXISTS (SELECT 1 FROM social_monitor_oauth_receipt.effects f
        WHERE f.attempt_id=a.attempt_id AND f.kind='feed' AND NOT EXISTS
          (SELECT 1 FROM social_monitor_oauth_receipt.effects b WHERE b.attempt_id=f.attempt_id AND b.kind='baseline' AND b.parent_id=f.item_id))
      AND (SELECT count(*)=1 FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        JOIN pg_class ix ON ix.oid=i.indexrelid JOIN pg_am am ON am.oid=ix.relam
        WHERE n.nspname='public' AND t.relname='feed_signal_baseline_samples' AND am.amname='btree'
        AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
        AND i.indnkeyatts=3 AND i.indnatts=3 AND i.indpred IS NULL AND i.indexprs IS NULL
        AND i.indkey[0]=(SELECT attnum FROM pg_attribute WHERE attrelid=t.oid AND attname='tenant_id' AND attnotnull)
        AND i.indkey[1]=(SELECT attnum FROM pg_attribute WHERE attrelid=t.oid AND attname='workspace_id' AND attnotnull)
        AND i.indkey[2]=(SELECT attnum FROM pg_attribute WHERE attrelid=t.oid AND attname='feed_item_id' AND attnotnull)
        AND (SELECT count(*)=3 FROM generate_series(0,2) pos JOIN pg_attribute att
          ON att.attrelid=t.oid AND att.attnum=i.indkey[pos] JOIN pg_opclass oc ON oc.oid=i.indclass[pos]
          WHERE i.indcollation[pos]=att.attcollation AND oc.opcmethod=am.oid
            AND oc.opcintype=att.atttypid AND oc.opcdefault))
      AND c.inserted=(SELECT count(*) FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND e.kind='source')
      AND c.projected=(SELECT count(*) FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND e.kind='feed')
      AND c.baseline=(SELECT count(*) FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND e.kind='baseline')
      AND NOT EXISTS (SELECT 1 FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND
        (e.transaction_id<>c.transaction_id OR CASE e.kind
          WHEN 'source' THEN NOT EXISTS (SELECT 1 FROM source_items s WHERE s.id=e.item_id AND s.provider_item_id=ANY(x.ids)
            AND encode(sha256(convert_to(to_jsonb(s)::text,'UTF8')),'hex')=e.row_sha256)
          WHEN 'feed' THEN NOT EXISTS (SELECT 1 FROM feed_items f JOIN source_items s ON s.id=f.source_item_id
            WHERE f.id=e.item_id AND f.source_item_id=e.parent_id AND s.provider_item_id=ANY(x.ids)
            AND s.tenant_id=a.tenant_id AND s.workspace_id=a.workspace_id AND s.source_binding_id=a.binding_id AND s.provider_key='reddit'
            AND encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex')=e.row_sha256)
          WHEN 'baseline' THEN NOT EXISTS (SELECT 1 FROM feed_signal_baseline_samples b WHERE b.id=e.item_id AND b.feed_item_id=e.parent_id
            AND encode(sha256(convert_to(to_jsonb(b)::text,'UTF8')),'hex')=e.row_sha256)
          ELSE true END))) THEN 'verified' ELSE 'unknown' END"
  guard_sql=$(reddit_oauth_native_writer_sql) || return 1
  if [[ $action == --seal ]]; then
    atomic_sql=$(reddit_oauth_atomic_seal_sql "$guard_sql" "$proof_sql" "$attempt" "$key" "$plan" "$manifest") || return 1
    if result=$(psql_data "$atomic_sql") && parsed=$(reddit_oauth_parse_transaction_output "$result" seal); then
      reddit_oauth_emit_checked_seal "$attempt" "$parsed"
      return $?
    fi
    # COMMIT may have succeeded even when the client received no acknowledgement.
    # Never repeat the seal write: only the locked, read-only lookup below may resolve it.
  fi
  "$fence" check-lock && role_closed "$attempt" && container_absent "social-posts-${attempt,,}" &&
    reddit_oauth_watchdog_armed_quiet "$attempt" "$state/posts-once/$attempt" || return 1
  atomic_sql=$(reddit_oauth_atomic_existing_seal_sql "$guard_sql" "$proof_sql" "$attempt" "$key" "$plan" "$manifest") || return 1
  result=$(psql_data "$atomic_sql") && parsed=$(reddit_oauth_parse_existing_seal_output "$result") || return 1
  reddit_oauth_emit_checked_seal "$attempt" "$parsed"
}

# The native catalog proof, exact rows and seal share one locked transaction.
# This function only formats already validated SQL and identities.
reddit_oauth_atomic_seal_sql() {
  [[ $# == 6 && -n $1 && -n $2 && $3 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $4 =~ ^[a-f0-9]{64}$ && $5 =~ ^[a-f0-9]{64}$ && $6 =~ ^[a-f0-9]{64}$ ]] || return 1
  local guard=${1%;} proof=${2%;} attempt=$3 key=$4 plan=$5 manifest=$6
  reddit_oauth_atomic_transaction_prefix "$attempt" "$key" "$plan" "$manifest" || return 1
  cat <<SQL
DO \$oauth\$ BEGIN
 IF ($guard) IS DISTINCT FROM 'verified' OR ($proof) IS DISTINCT FROM 'verified'
 THEN RAISE EXCEPTION 'OAuth guarded proof refused'; END IF;
 PERFORM social_monitor_oauth_receipt.seal_completion('$attempt','$manifest','$key','$plan');
END \$oauth\$;
COMMIT;
SELECT seal_sha256 AS seal FROM social_monitor_oauth_receipt.completions WHERE attempt_id='$attempt' AND kind='WRITES';
SQL
}
# Resolve an already committed seal without performing a second seal write.
reddit_oauth_atomic_existing_seal_sql() {
  [[ $# == 6 && -n $1 && -n $2 && $3 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $4 =~ ^[a-f0-9]{64}$ && $5 =~ ^[a-f0-9]{64}$ && $6 =~ ^[a-f0-9]{64}$ ]] || return 1
  local guard=${1%;} proof=${2%;} attempt=$3 key=$4 plan=$5 manifest=$6
  reddit_oauth_atomic_transaction_prefix "$attempt" "$key" "$plan" "$manifest" || return 1
  cat <<SQL
DO \$oauth\$ BEGIN
 IF ($guard) IS DISTINCT FROM 'verified' OR ($proof) IS DISTINCT FROM 'verified'
   OR NOT EXISTS (SELECT 1 FROM social_monitor_oauth_receipt.completions c
     WHERE c.attempt_id='$attempt' AND c.kind='WRITES'
       AND social_monitor_oauth_receipt.verify_completion('$attempt','$manifest','$key','$plan',c.seal_sha256))
 THEN RAISE EXCEPTION 'OAuth committed seal unavailable'; END IF;
END \$oauth\$;
SELECT seal_sha256 AS seal FROM social_monitor_oauth_receipt.completions WHERE attempt_id='$attempt' AND kind='WRITES';
COMMIT;
SQL
}

reddit_oauth_atomic_transaction_prefix() {
  [[ $# == 4 && $1 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $2 =~ ^[a-f0-9]{64}$ && $3 =~ ^[a-f0-9]{64}$ && $4 =~ ^[a-f0-9]{64}$ ]] || return 1
  local attempt=$1 key=$2 plan=$3 manifest=$4
  cat <<SQL
BEGIN;
SET LOCAL lock_timeout='1000ms';
SET LOCAL statement_timeout='5000ms';
SET LOCAL TIME ZONE 'UTC';
LOCK TABLE pg_catalog.pg_authid,pg_catalog.pg_auth_members,pg_catalog.pg_proc,pg_catalog.pg_class,
  pg_catalog.pg_namespace,pg_catalog.pg_attribute,pg_catalog.pg_constraint,pg_catalog.pg_trigger,
  pg_catalog.pg_language,pg_catalog.pg_rewrite,pg_catalog.pg_policy,pg_catalog.pg_type,
  pg_catalog.pg_inherits,pg_catalog.pg_parameter_acl,pg_catalog.pg_index,pg_catalog.pg_database,
  pg_catalog.pg_collation,pg_catalog.pg_operator,pg_catalog.pg_opclass,pg_catalog.pg_am,
  pg_catalog.pg_amproc,pg_catalog.pg_cast IN SHARE MODE;
LOCK TABLE public.source_bindings,public.source_catalog_entries IN SHARE MODE;
LOCK TABLE social_monitor_oauth_receipt.admissions,social_monitor_oauth_receipt.active_writer,
  social_monitor_oauth_receipt.effects,social_monitor_oauth_receipt.commits,
  social_monitor_oauth_receipt.completions IN SHARE ROW EXCLUSIVE MODE;
DO \$rows\$ BEGIN
PERFORM s.id FROM public.source_items s JOIN social_monitor_oauth_receipt.admissions a
  ON a.attempt_id='$attempt' AND a.partition_key='$key' AND a.plan_sha256='$plan' AND a.manifest_sha256='$manifest'
  WHERE s.tenant_id=a.tenant_id AND s.workspace_id=a.workspace_id AND s.provider_key='reddit'
    AND s.source_binding_id=a.binding_id AND s.provider_item_id=ANY(a.selected_ids)
  ORDER BY s.id FOR UPDATE OF s;
PERFORM f.id FROM public.feed_items f JOIN public.source_items s ON s.id=f.source_item_id
  JOIN social_monitor_oauth_receipt.admissions a ON a.attempt_id='$attempt' AND a.partition_key='$key'
    AND a.plan_sha256='$plan' AND a.manifest_sha256='$manifest'
  WHERE s.tenant_id=a.tenant_id AND s.workspace_id=a.workspace_id AND s.provider_key='reddit'
    AND s.source_binding_id=a.binding_id AND s.provider_item_id=ANY(a.selected_ids)
    AND f.tenant_id=a.tenant_id AND f.workspace_id=a.workspace_id AND f.interest_id=a.interest_id
    AND f.source_binding_id=a.binding_id AND f.provider_key='reddit'
  ORDER BY f.id FOR UPDATE OF f;
PERFORM b.id FROM public.feed_signal_baseline_samples b JOIN social_monitor_oauth_receipt.effects e
  ON e.attempt_id='$attempt' AND e.kind='baseline' AND e.item_id=b.id
  ORDER BY b.id FOR UPDATE OF b;
END \$rows\$;
SQL
}

# Recovery with a durable proof may validate while the watchdog is still armed;
# ordinary history admission continues to require it stopped and quiescent.
reddit_oauth_completion_watchdog_ready() {
  [[ $# == 2 ]] || return 1
  case "$2" in
    --armed) reddit_oauth_watchdog_armed_quiet "$1" "$state/posts-once/$1" ;;
    '') watchdog_inactive "social-posts-wd-${1#*-}" ;;
    *) return 1 ;;
  esac
}

# Verifies immutable metadata, not mutable source/feed/baseline rows.
reddit_oauth_verify_completion() {
  return 1 # Prior verification remains blocked until narrow custody is proven.
  [[ ( $# == 5 || ( $# == 6 && ${6:-} == --armed ) ) && $1 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $2 =~ ^[a-f0-9]{64}$ && $3 =~ ^[a-f0-9]{64}$ && $4 =~ ^[a-f0-9]{64}$ && $5 =~ ^[a-f0-9]{64}$ ]] || return 1
  local watchdog_mode=${6:-} result guard_sql atomic_sql parsed
  "$fence" check-lock && role_closed "$1" && container_absent "social-posts-${1,,}" &&
    reddit_oauth_completion_watchdog_ready "$1" "$watchdog_mode" && [[ $(reddit_oauth_native_writer_verify) == verified ]] || return 1
  guard_sql=$(reddit_oauth_native_writer_sql) || return 1
  atomic_sql=$(reddit_oauth_atomic_verify_sql "$guard_sql" "$1" "$2" "$3" "$4" "$5") || return 1
  result=$(psql_data "$atomic_sql") && parsed=$(reddit_oauth_parse_transaction_output "$result" verify) || return 1
  "$fence" check-lock && role_closed "$1" && container_absent "social-posts-${1,,}" &&
    reddit_oauth_completion_watchdog_ready "$1" "$watchdog_mode" || return 1
  printf '%s\n' "$parsed"
}
reddit_oauth_atomic_verify_sql() {
  [[ $# == 6 && -n $1 && $2 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $3 =~ ^[a-f0-9]{64}$ && $4 =~ ^[a-f0-9]{64}$ && $5 =~ ^[a-f0-9]{64}$ && $6 =~ ^[a-f0-9]{64}$ ]] || return 1
  local guard=${1%;} attempt=$2 key=$3 plan=$4 manifest=$5 seal=$6
  reddit_oauth_atomic_transaction_prefix "$attempt" "$key" "$plan" "$manifest" || return 1
  cat <<SQL
DO \$oauth\$ BEGIN
 IF ($guard) IS DISTINCT FROM 'verified' OR NOT social_monitor_oauth_receipt.verify_completion('$attempt','$manifest','$key','$plan','$seal')
 THEN RAISE EXCEPTION 'OAuth prior proof refused'; END IF;
END \$oauth\$;
COMMIT;
SELECT 'verified' AS result;
SQL
}

# Disabled pending proof of the full v2 write surface and trigger custody.
reddit_oauth_seal_no_write() { return 1; }
reddit_oauth_verify_no_write() { return 1; }
