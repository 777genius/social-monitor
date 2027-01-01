# Unrendered additive native router candidate. Never source without custody and SHA pins.
reddit_oauth_profile=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-qualified-profile.json
reddit_oauth_profile_sha=UNRENDERED_AUTHENTIC_PROFILE_SHA256
reddit_oauth_manifest=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-qualified-manifest.json
reddit_oauth_manifest_sha=UNRENDERED_AUTHENTIC_MANIFEST_SHA256
reddit_oauth_entry=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-prepared-entrypoint.sh
reddit_oauth_entry_sha=UNRENDERED_ENTRYPOINT_SHA256
reddit_oauth_claim_module=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-claim.sh
reddit_oauth_claim_sha=UNRENDERED_CLAIM_MODULE_SHA256
reddit_oauth_registrar_module=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-registrar.sh
reddit_oauth_registrar_sha=UNRENDERED_REGISTRAR_SHA256
reddit_oauth_proof_module=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-receipt-verify.sh
reddit_oauth_proof_sha=UNRENDERED_PROOF_SHA256
reddit_oauth_guard_module=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-native-writer-guard.sh
reddit_oauth_guard_sha=UNRENDERED_NATIVE_GUARD_SHA256
reddit_oauth_launcher_module=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-launcher-completion.sh
reddit_oauth_launcher_sha=ceb8080d60265d47cbe9ac1629efcf3b57ef60598671d0520f33b42e2a9bed9f

# The router sets today from its UTC start timestamp. Accept only canonical,
# real Gregorian dates that were already closed at that instant.
reddit_oauth_closed_day() {
  [[ $# == 1 && $1 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && $1 != 0000-* &&
     ${today:-} =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && $1 < "$today" ]] || return 1
  [[ $(date -u -d "$1" +%F) == "$1" ]]
}

reddit_oauth_asset() {
  [[ $# == 3 && $2 =~ ^[a-f0-9]{64}$ && -f $1 && ! -L $1 &&
     $(stat -c '%u:%g:%a:%h' "$1") == "0:0:$3:1" && $(sha256sum "$1" | cut -d' ' -f1) == "$2" ]]
}
reddit_oauth_modules_load() {
  reddit_oauth_asset "$reddit_oauth_profile" "$reddit_oauth_profile_sha" 600 &&
    reddit_oauth_asset "$reddit_oauth_manifest" "$reddit_oauth_manifest_sha" 600 &&
    reddit_oauth_asset "$reddit_oauth_entry" "$reddit_oauth_entry_sha" 644 &&
    reddit_oauth_asset "$reddit_oauth_claim_module" "$reddit_oauth_claim_sha" 644 &&
    reddit_oauth_asset "$reddit_oauth_registrar_module" "$reddit_oauth_registrar_sha" 644 &&
    reddit_oauth_asset "$reddit_oauth_proof_module" "$reddit_oauth_proof_sha" 644 &&
    reddit_oauth_asset "$reddit_oauth_guard_module" "$reddit_oauth_guard_sha" 644 &&
    reddit_oauth_asset "$reddit_oauth_launcher_module" "$reddit_oauth_launcher_sha" 644 || return 1
  source "$reddit_oauth_claim_module" && source "$reddit_oauth_registrar_module" &&
    source "$reddit_oauth_proof_module" && source "$reddit_oauth_guard_module" &&
    source "$reddit_oauth_launcher_module" || return 1
}
reddit_oauth_import_init() {
  [[ $# == 1 && $1 =~ ^[a-f0-9]{64}$ ]] || return 1
  reddit_oauth_modules_load || return 1
  jq -e --slurpfile manifest "$reddit_oauth_manifest" --arg sha "$reddit_oauth_manifest_sha" \
    '.manifest==$manifest[0] and .manifestSha256==$sha' "$reddit_oauth_profile" >/dev/null || return 1
  reddit_oauth_key=$1
  reddit_oauth_partition=$(jq -ce --arg key "$1" '[.partitions[]|select(.key==$key)]|if length==1 then .[0] else error("partition") end' "$reddit_oauth_manifest") || return 1
  day=$(jq -er '.day' <<< "$reddit_oauth_partition") || return 1
  reddit_oauth_plan=$(jq -er '.planSha256' <<< "$reddit_oauth_partition") || return 1
  reddit_oauth_dataset=$(jq -er '.datasetSha256' "$reddit_oauth_manifest") || return 1
  image=$(jq -er '.image' "$reddit_oauth_profile") || return 1
  reddit_oauth_input=$(jq -er '.inputHostRoot' "$reddit_oauth_profile") || return 1
  reddit_oauth_closed_day "$day" || return 1
  [[ $reddit_oauth_plan =~ ^[a-f0-9]{64}$ &&
     $reddit_oauth_dataset =~ ^[a-f0-9]{64}$ && $image =~ ^sha256:[a-f0-9]{64}$ &&
     $reddit_oauth_input =~ ^/var/lib/platform/social-monitor/reddit-oauth-inputs/[A-Za-z0-9_-]{1,96}$ &&
     -d $reddit_oauth_input && ! -L $reddit_oauth_input && $(stat -c '%u:%g:%a' "$reddit_oauth_input") == 0:0:700 &&
     -f $reddit_oauth_input/manifest.json && ! -L $reddit_oauth_input/manifest.json &&
     $(stat -c '%u:%g:%a:%h' "$reddit_oauth_input/manifest.json") == 0:0:600:1 &&
     $(sha256sum "$reddit_oauth_input/manifest.json" | cut -d' ' -f1) == "$reddit_oauth_manifest_sha" ]] || return 1
  local parent=$reddit_oauth_input
  while [[ $parent != / ]]; do
    [[ -d $parent && ! -L $parent && $(stat -c %u "$parent") == 0 ]] || return 1
    (( (8#$(stat -c %a "$parent") & 8#022) == 0 )) || return 1
    parent=${parent%/*}; [[ -n $parent ]] || parent=/
  done
}
# Parse only the one recovery target; the caller must scan every other history
# record under fd9 before invoking reddit_oauth_recover_unknown.
reddit_oauth_recovery_init() {
  [[ $# == 1 && $1 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || return 1
  reddit_oauth_recovery_id=$1; reddit_oauth_recovery_seen=0
  reddit_oauth_modules_load || return 1
  local recovery_state="$state/posts-once/$reddit_oauth_recovery_id/state"
  local -a recovery_fields
  [[ -f $recovery_state && ! -L $recovery_state && $(stat -c '%u:%g:%a:%h' "$recovery_state") == 0:0:600:1 &&
     $(wc -l < "$recovery_state") == 1 ]] || return 1
  read -r -a recovery_fields < "$recovery_state" || return 1
  [[ ${recovery_fields[2]:-} == date=* ]] || return 1
  day=${recovery_fields[2]#date=}
  [[ ${recovery_fields[0]:-} =~ ^(STARTED|FAILED_POSSIBLE_WRITES|IMPORT_COMPLETED)$ &&
     ${recovery_fields[1]:-} == mode=import-reddit-oauth-prepared && ${recovery_fields[2]:-} == date=* ]] &&
    reddit_oauth_closed_day "$day"
}
reddit_oauth_import_run() {
  "$fence" check-lock && revoke_role || exit 78
  local ledger="$state/reddit-oauth-qualified-journals"
  [[ -e $ledger ]] || mkdir -m 700 "$ledger" || exit 78
  [[ -d $ledger && ! -L $ledger && $(stat -c '%u:%g:%a' "$ledger") == 0:0:700 ]] || exit 78
  before=$(psql_data 'SELECT (SELECT count(*) FROM source_items)||chr(44)||(SELECT count(*) FROM feed_items)') || exit 78
  [[ $before =~ ^[0-9]+,[0-9]+$ ]] || exit 78
  uuid=$(cat /proc/sys/kernel/random/uuid); id="$started-$uuid"; name="social-posts-${id,,}"
  watchdog_unit="social-posts-wd-$uuid"; artifact="reddit-oauth-import-${day//-/}-${reddit_oauth_key:0:12}-$uuid"
  record="$state/posts-once/$id"; until=$(date -u -d '+30 minutes' +%FT%TZ)
  mkdir -m 700 "$record" "$record/import-claim" || exit 78
  jq '{role: .new_name, oid: .new_oid}' "$state/current-partial-R-closure-20261006/closed-v2.receipt" > "$record/generation-role" || exit 78
  # A crash at any point from here leaves a visible nonterminal UNKNOWN record.
  printf 'STARTED mode=import-reddit-oauth-prepared date=%s artifact=%s image=%s before=%s watchdog=%s credential_deadline=%s import=%s plan_sha256=%s claim_sha256=%064d manifest_sha256=%s\n' \
    "$day" "$artifact" "$image" "$before" "$watchdog_unit" "$until" "$reddit_oauth_key" "$reddit_oauth_plan" 0 "$reddit_oauth_manifest_sha" > "$record/state" || exit 78
  sync -f "$record/state" "$record/generation-role" "$record/import-claim" "$record" "$state/posts-once" || exit 78
  reddit_oauth_registered=0; collector_rc=125; collector_quiesced=0
  trap reddit_oauth_import_cleanup EXIT
  trap 'exit 130' INT; trap 'exit 143' TERM
  reddit_oauth_reserve_native_claim "$reddit_oauth_key" "$reddit_oauth_plan" "$reddit_oauth_manifest_sha" "$id" "$reddit_oauth_dataset" || exit 75
  reddit_oauth_write_attempt_claim "$reddit_oauth_key" "$reddit_oauth_plan" "$reddit_oauth_manifest_sha" "$id" "$reddit_oauth_dataset" || exit 75
  reddit_oauth_attempt_claim_sha=$(sha256sum "$record/import-claim/reddit-oauth-import-claim.json" | cut -d' ' -f1)
  [[ $reddit_oauth_attempt_claim_sha =~ ^[a-f0-9]{64}$ ]] || exit 78
  printf 'STARTED mode=import-reddit-oauth-prepared date=%s artifact=%s image=%s before=%s watchdog=%s credential_deadline=%s import=%s plan_sha256=%s claim_sha256=%s manifest_sha256=%s\n' \
    "$day" "$artifact" "$image" "$before" "$watchdog_unit" "$until" "$reddit_oauth_key" "$reddit_oauth_plan" "$reddit_oauth_attempt_claim_sha" "$reddit_oauth_manifest_sha" > "$record/state.next" || exit 78
  sync -f "$record/state.next" && mv "$record/state.next" "$record/state" && sync -f "$record/state" "$record" || exit 78
  launcher_start_sha=$(reddit_oauth_launcher_bind_start "$record" "$id") || exit 78
  reddit_oauth_register_admission "$id" "$reddit_oauth_key" "$reddit_oauth_plan" "$reddit_oauth_manifest_sha" "$reddit_oauth_dataset" || exit 75
  reddit_oauth_registered=1
  systemd-run --quiet --unit="$watchdog_unit" --on-active=31m --on-unit-active=1m \
    --property=Type=oneshot --property=TimeoutStartSec=5m /usr/local/sbin/social-monitor-posts-once watchdog "$id" || exit 78
  systemctl is-active --quiet "$watchdog_unit.timer" || exit 78
  [[ $("$fence" admit) == "$role" ]] || exit 75
  "$fence" open-attempt "$id" "$until" '' >/dev/null || exit 75
  ( umask 077; set -C; timeout --signal=TERM --kill-after=3s 30s docker create --pull=never --name "$name" \
    --network platform-social-monitor --ip 172.24.10.9 --add-host host.docker.internal:host-gateway \
    --user 0:0 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 128 --memory 1g --cpus 1 \
    --mount "type=bind,source=$reddit_oauth_input,destination=/input-source/reddit-oauth,readonly" \
    --mount "type=bind,source=$record/import-claim,destination=/run/social-monitor,readonly" \
    --mount "type=bind,source=$ledger,destination=$ledger,readonly" \
    --mount "type=bind,source=$reddit_oauth_entry,destination=/run/bootstrap/reddit-oauth-prepared-entrypoint.sh,readonly" \
    --mount type=bind,source=/etc/platform/projects/social-monitor/secrets/postgres-collection-password,destination=/run/secrets/postgres-collection-password,readonly \
    --mount type=bind,source=/etc/platform/projects/social-monitor/secrets/postgres-ca.crt,destination=/run/postgres-ca.crt,readonly \
    --entrypoint /bin/sh "$image" /run/bootstrap/reddit-oauth-prepared-entrypoint.sh "$reddit_oauth_manifest_sha" "$reddit_oauth_key" "$id" "$reddit_oauth_attempt_claim_sha" \
    > "$record/launcher-create.stdout" 2> "$record/launcher-create.log" ) || exit 78
  container_id=$(reddit_oauth_read_container_id "$record/launcher-create.stdout") || exit 78
  reddit_oauth_launcher_create_ack "$record" "$id" "$launcher_start_sha" "$container_id" || exit 78
  ( umask 077; set -C; timeout --signal=TERM --kill-after=3s 30s docker start "$container_id" \
      > "$record/launcher-start.stdout" 2> "$record/launcher-start.log" ) || exit 78
  started_id=$(reddit_oauth_read_container_id "$record/launcher-start.stdout") || exit 78
  [[ $started_id == "$container_id" ]] || exit 78
  reddit_oauth_launcher_start_ack "$record" "$id" "$launcher_start_sha" "$container_id" || exit 78
  set +e
  ( umask 077; set -C; timeout --signal=TERM --kill-after=15s 25m docker wait "$container_id" \
      > "$record/launcher-wait-output" 2> "$record/launcher-wait.log" ) &
  collector_pid=$!
  reddit_oauth_launcher_wait "$record" "$id" "$launcher_start_sha" "$collector_pid" "$container_id" || :
  set -e
  exit "$collector_rc"
}
reddit_oauth_import_cleanup() {
  local rc=$? safe=1 status=FAILED_POSSIBLE_WRITES proof state_sha seal kind launcher_sha terminal
  trap - EXIT INT TERM; set +e
  if [[ -n ${collector_pid:-} ]] && kill -0 "$collector_pid" 2>/dev/null; then kill -TERM "$collector_pid" 2>/dev/null; fi
  if revoke_role && remove_container "$name" && role_closed "$id" && container_absent "$name" &&
     [[ $collector_quiesced == 1 && ! -e $record/watchdog-fired && ! -L $record/watchdog-fired && $reddit_oauth_registered == 1 ]] &&
     reddit_oauth_launcher_completion_valid "$record" "$id" "$day" "$reddit_oauth_key" "$reddit_oauth_plan" "$reddit_oauth_attempt_claim_sha" "$reddit_oauth_manifest_sha" "$image"; then
    if [[ $(psql_data "SELECT 'closed' FROM social_monitor_oauth_receipt.close_admission('$id')") == closed ]] &&
       [[ $(reddit_oauth_native_writer_verify) == verified ]]; then
      seal=$(reddit_oauth_receipt_verify "$id" "$reddit_oauth_key" "$reddit_oauth_plan" "$reddit_oauth_manifest_sha" --seal) &&
        [[ $seal =~ ^[a-f0-9]{64}$ ]] && { safe=0; kind=WRITES; }
      # No receipt remains UNKNOWN until full write-surface and trigger custody are proven.
    fi
  fi
  [[ $safe != 0 ]] || { status=IMPORT_COMPLETED; rc=0; }
  [[ $safe == 0 ]] || rc=1
  printf -v terminal '%s mode=import-reddit-oauth-prepared date=%s artifact=%s import=%s plan_sha256=%s claim_sha256=%s manifest_sha256=%s' \
    "$status" "$day" "$artifact" "$reddit_oauth_key" "$reddit_oauth_plan" "${reddit_oauth_attempt_claim_sha:-unknown}" "$reddit_oauth_manifest_sha"
  reddit_oauth_publish_line "$record" state.next state "$terminal" || rc=1
  if [[ $rc == 0 ]]; then
    state_sha=$(sha256sum "$record/state" | cut -d' ' -f1)
    launcher_sha=$(sha256sum "$record/launcher-finished" | cut -d' ' -f1)
    [[ $launcher_sha =~ ^[a-f0-9]{64}$ ]] || rc=1
    proof="v1 kind=$kind sha256=$state_sha claim_sha256=$reddit_oauth_attempt_claim_sha manifest_sha256=$reddit_oauth_manifest_sha launcher_sha256=$launcher_sha seal_sha256=$seal"
    [[ $rc == 0 ]] && reddit_oauth_publish_line "$record" completion-proof.next completion-proof "$proof" || rc=1
  fi
  if [[ $rc == 0 ]]; then
    reddit_oauth_stop_after_proof "$record" "$id" "$watchdog_unit" "$proof" || rc=1
  fi
  printf 'reddit-oauth-import state=%s exit=%s\n' "$status" "$rc"
  exit "$rc"
}

reddit_oauth_previous_valid() {
  [[ ( $# == 2 || ( $# == 3 && ${3:-} == --armed ) ) && ${#previous_fields[@]} == 8 && ${previous_fields[0]} == IMPORT_COMPLETED &&
     ${previous_fields[1]} == mode=import-reddit-oauth-prepared && ${previous_fields[2]} == date=* &&
     ${previous_fields[3]} == artifact=* && ${previous_fields[4]} == import=* && ${previous_fields[5]} == plan_sha256=* &&
     ${previous_fields[6]} == claim_sha256=* && ${previous_fields[7]} == manifest_sha256=* ]] || return 1
  reddit_oauth_modules_load || return 1
  local record_path=$1 physical=$2 key=${previous_fields[4]#import=} plan=${previous_fields[5]#plan_sha256=}
  local claim=${previous_fields[6]#claim_sha256=} manifest=${previous_fields[7]#manifest_sha256=} partition date dataset expected state_sha seal proof_line kind launcher_sha image
  [[ $physical =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $key =~ ^[a-f0-9]{64}$ && $plan =~ ^[a-f0-9]{64}$ && $claim =~ ^[a-f0-9]{64}$ && $manifest == "$reddit_oauth_manifest_sha" ]] || return 1
  partition=$(jq -ce --arg key "$key" '[.partitions[]|select(.key==$key)]|if length==1 then .[0] else error("partition") end' "$reddit_oauth_manifest") || return 1
  date=$(jq -er '.day' <<< "$partition") || return 1
  reddit_oauth_closed_day "$date" || return 1
  dataset=$(jq -er '.datasetSha256' "$reddit_oauth_manifest") || return 1
  image=$(jq -er ".image" "$reddit_oauth_profile") || return 1
  [[ ${previous_fields[2]} == "date=$date" && ${previous_fields[3]} == "artifact=reddit-oauth-import-${date//-/}-${key:0:12}-${physical#*-}" &&
     $(jq -er '.planSha256' <<< "$partition") == "$plan" && $dataset =~ ^[a-f0-9]{64}$ ]] || return 1
  local claim_file="$record_path/import-claim/reddit-oauth-import-claim.json" ledger="$state/reddit-oauth-qualified-journals"
  [[ -f $claim_file && ! -L $claim_file && $(stat -c '%u:%g:%a:%h' "$claim_file") == 0:0:600:1 &&
     $(sha256sum "$claim_file" | cut -d' ' -f1) == "$claim" &&
     -f $ledger/$key.native-claim && ! -L $ledger/$key.native-claim &&
     $(stat -c '%u:%g:%a:%h' "$ledger/$key.native-claim") == 0:0:600:1 &&
     $(cat "$ledger/$key.native-claim") == "id=$physical plan_sha256=$plan manifest_sha256=$manifest" &&
     -f $ledger/dataset-$dataset.manifest-pin && ! -L $ledger/dataset-$dataset.manifest-pin &&
     $(stat -c '%u:%g:%a:%h' "$ledger/dataset-$dataset.manifest-pin") == 0:0:600:1 &&
     $(cat "$ledger/dataset-$dataset.manifest-pin") == "$manifest" &&
     -f $record_path/state && ! -L $record_path/state && -f $record_path/completion-proof && ! -L $record_path/completion-proof &&
     $(stat -c '%u:%g:%a:%h' "$record_path/completion-proof") == 0:0:600:1 &&
     ! -e $record_path/watchdog-fired && ! -L $record_path/watchdog-fired ]] || return 1
  expected=$(jq -cnS --arg attempt "$physical" --arg manifest "$manifest" --arg key "$key" --arg plan "$plan" \
    '{schemaVersion:1,mode:"reddit-oauth-prepared",attemptId:$attempt,manifestSha256:$manifest,partitionKey:$key,planSha256:$plan}') || return 1
  [[ $(jq -cS . "$claim_file") == "$expected" ]] || return 1
  reddit_oauth_launcher_completion_valid "$record_path" "$physical" "$date" "$key" "$plan" "$claim" "$manifest" "$image" || return 1
  launcher_sha=$(sha256sum "$record_path/launcher-finished" | cut -d' ' -f1) || return 1
  state_sha=$(sha256sum "$record_path/state" | cut -d' ' -f1) || return 1
  proof_line=$(cat "$record_path/completion-proof") || return 1
  [[ $proof_line =~ ^v1\ kind=(WRITES)\ sha256=$state_sha\ claim_sha256=$claim\ manifest_sha256=$manifest\ launcher_sha256=$launcher_sha\ seal_sha256=([a-f0-9]{64})$ ]] || return 1
  kind=${BASH_REMATCH[1]}; seal=${BASH_REMATCH[2]}
  local -a watchdog_mode=()
  [[ $# == 2 ]] || watchdog_mode=(--armed)
  [[ $kind == WRITES && $(reddit_oauth_native_writer_verify) == verified ]] &&
    [[ $(reddit_oauth_verify_completion "$physical" "$key" "$plan" "$manifest" "$seal" "${watchdog_mode[@]}") == verified ]]
}

# Read-only status under fd9. UNKNOWN includes absent, malformed, incomplete,
# or unqualified evidence; only the existing durable receipt verifier can
# establish COMPLETED. Never create a claim or attempt during observation.
reddit_oauth_partition_status() (
  local ledger="$state/reddit-oauth-qualified-journals" native attempt line record
  local -a claim_fields previous_fields
  # The normal role_closed may reconcile by changing a role. Status uses the
  # native history-only check after full admission and never invokes that path.
  role_closed() {
    [[ $# == 1 && $("$fence" history-role-closed "$1") == social_monitor_collection_v2 ]]
  }
  if [[ $# == 0 && $reddit_oauth_key =~ ^[a-f0-9]{64}$ && $reddit_oauth_plan =~ ^[a-f0-9]{64}$ ]] &&
     "$fence" check-lock && [[ $("$fence" admit) == social_monitor_collection_v2 ]] &&
     reddit_oauth_modules_load &&
     [[ -d $ledger && ! -L $ledger && $(stat -c '%u:%g:%a' "$ledger") == 0:0:700 ]]; then
    native="$ledger/$reddit_oauth_key.native-claim"
    if [[ -f $native && ! -L $native && $(stat -c '%u:%g:%a:%h' "$native") == 0:0:600:1 &&
          $(wc -l < "$native") == 1 ]] && read -r -a claim_fields < "$native" &&
       [[ ${#claim_fields[@]} == 3 && ${claim_fields[0]} == id=* &&
          ${claim_fields[1]} == "plan_sha256=$reddit_oauth_plan" &&
          ${claim_fields[2]} == "manifest_sha256=$reddit_oauth_manifest_sha" ]]; then
      attempt=${claim_fields[0]#id=}; record="$state/posts-once/$attempt"
      if [[ $attempt =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
            -d $record && ! -L $record && $(stat -c '%u:%g:%a' "$record") == 0:0:700 &&
            -f $record/state && ! -L $record/state && $(stat -c '%u:%g:%a:%h' "$record/state") == 0:0:600:1 &&
            $(wc -l < "$record/state") == 1 ]] && line=$(cat "$record/state") &&
         read -r -a previous_fields <<< "$line" && [[ ${previous_fields[4]:-} == "import=$reddit_oauth_key" ]] &&
         reddit_oauth_previous_valid "$record" "$attempt" && role_closed "$attempt" &&
         container_absent "social-posts-${attempt,,}" && watchdog_inactive "social-posts-wd-${attempt#*-}" &&
         reddit_oauth_previous_valid "$record" "$attempt" && "$fence" check-lock; then
        printf 'COMPLETED\n'; return 0
      fi
    fi
  fi
  printf 'UNKNOWN\n'; return 75
)

# Close an active admission once; an already-closed admission is observed
# without rewriting its row on every recovery attempt.
reddit_oauth_close_admission_sql() {
  [[ $# == 4 && $1 =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $2 =~ ^[a-f0-9]{64}$ && $3 =~ ^[a-f0-9]{64}$ && $4 =~ ^[a-f0-9]{64}$ ]] || return 1
  local attempt=$1 key=$2 plan=$3 manifest=$4
  cat <<SQL
WITH closed AS (UPDATE social_monitor_oauth_receipt.active_writer w SET attempt_id=NULL
  FROM social_monitor_oauth_receipt.admissions a
  WHERE a.attempt_id='$attempt' AND a.partition_key='$key' AND a.plan_sha256='$plan' AND a.manifest_sha256='$manifest'
    AND w.writer_oid=a.writer_oid AND w.attempt_id=a.attempt_id RETURNING 1)
SELECT CASE WHEN (SELECT count(*) FROM closed)=1 OR EXISTS (
  SELECT 1 FROM social_monitor_oauth_receipt.active_writer w JOIN social_monitor_oauth_receipt.admissions a ON a.writer_oid=w.writer_oid
  WHERE a.attempt_id='$attempt' AND a.partition_key='$key' AND a.plan_sha256='$plan' AND a.manifest_sha256='$manifest'
    AND w.attempt_id IS NULL) THEN 'closed' ELSE 'unknown' END;
SQL
}

# Explicit recovery only: an unregistered, incomplete or uncertain attempt stays UNKNOWN.
# Caller must hold the existing native lock and must not skip older UNKNOWN records.
reddit_oauth_recover_unknown() {
  [[ $# == 2 && ${EUID:-$(id -u)} == 0 ]] || return 1
  local record_path=$1 id=$2 line status key plan claim manifest date artifact image watchdog part dataset expected result state_sha proof seal kind launcher_sha terminal
  local -a fields
  [[ $id =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $record_path == "$state/posts-once/$id" && -d $record_path && ! -L $record_path &&
     $(stat -c '%u:%g:%a' "$record_path") == 0:0:700 && -f $record_path/state && ! -L $record_path/state &&
     $(stat -c '%u:%g:%a:%h' "$record_path/state") == 0:0:600:1 && $(wc -l < "$record_path/state") == 1 ]] || return 1
  reddit_oauth_modules_load && "$fence" check-lock || return 1
  line=$(cat "$record_path/state") || return 1
  read -r -a fields <<< "$line"; status=${fields[0]:-}
  if [[ $status == STARTED && ${#fields[@]} == 12 && ${fields[1]} == mode=import-reddit-oauth-prepared &&
        ${fields[2]} == date=* && ${fields[3]} == artifact=* && ${fields[4]} == image=* &&
        ${fields[5]} == before=* && ${fields[6]} == watchdog=* && ${fields[7]} == credential_deadline=* &&
        ${fields[8]} == import=* && ${fields[9]} == plan_sha256=* && ${fields[10]} == claim_sha256=* && ${fields[11]} == manifest_sha256=* ]]; then
    date=${fields[2]#date=}; artifact=${fields[3]#artifact=}; image=${fields[4]#image=}; watchdog=${fields[6]#watchdog=}
    key=${fields[8]#import=}; plan=${fields[9]#plan_sha256=}; claim=${fields[10]#claim_sha256=}; manifest=${fields[11]#manifest_sha256=}
    [[ ${fields[5]#before=} =~ ^[0-9]+,[0-9]+$ && $image == "$(jq -er .image "$reddit_oauth_profile")" &&
       $watchdog == "social-posts-wd-${id#*-}" ]] || return 1
  elif [[ ( $status == FAILED_POSSIBLE_WRITES || $status == IMPORT_COMPLETED ) && ${#fields[@]} == 8 && ${fields[1]} == mode=import-reddit-oauth-prepared &&
          ${fields[2]} == date=* && ${fields[3]} == artifact=* && ${fields[4]} == import=* &&
          ${fields[5]} == plan_sha256=* && ${fields[6]} == claim_sha256=* && ${fields[7]} == manifest_sha256=* ]]; then
    date=${fields[2]#date=}; artifact=${fields[3]#artifact=}; key=${fields[4]#import=}; plan=${fields[5]#plan_sha256=}
    claim=${fields[6]#claim_sha256=}; manifest=${fields[7]#manifest_sha256=}; watchdog="social-posts-wd-${id#*-}"
  else return 1; fi
  reddit_oauth_closed_day "$date" || return 1
  [[ $key =~ ^[a-f0-9]{64}$ && $plan =~ ^[a-f0-9]{64}$ &&
     $claim =~ ^[a-f0-9]{64}$ && $manifest == "$reddit_oauth_manifest_sha" &&
     $artifact == "reddit-oauth-import-${date//-/}-${key:0:12}-${id#*-}" ]] || return 1
  part=$(jq -ce --arg key "$key" '[.partitions[]|select(.key==$key)]|if length==1 then .[0] else error("partition") end' "$reddit_oauth_manifest") || return 1
  dataset=$(jq -er '.datasetSha256' "$reddit_oauth_manifest") || return 1
  [[ $(jq -er '.day' <<< "$part") == "$date" && $(jq -er '.planSha256' <<< "$part") == "$plan" && $dataset =~ ^[a-f0-9]{64}$ ]] || return 1
  local ledger="$state/reddit-oauth-qualified-journals" claim_file="$record_path/import-claim/reddit-oauth-import-claim.json"
  [[ -f $claim_file && ! -L $claim_file && $(stat -c '%u:%g:%a:%h' "$claim_file") == 0:0:600:1 &&
     $(sha256sum "$claim_file" | cut -d' ' -f1) == "$claim" &&
     -f $ledger/$key.native-claim && ! -L $ledger/$key.native-claim && $(stat -c '%u:%g:%a:%h' "$ledger/$key.native-claim") == 0:0:600:1 &&
     $(cat "$ledger/$key.native-claim") == "id=$id plan_sha256=$plan manifest_sha256=$manifest" &&
     -f $ledger/dataset-$dataset.manifest-pin && ! -L $ledger/dataset-$dataset.manifest-pin &&
     $(stat -c '%u:%g:%a:%h' "$ledger/dataset-$dataset.manifest-pin") == 0:0:600:1 &&
     $(cat "$ledger/dataset-$dataset.manifest-pin") == "$manifest" ]] || return 1
  expected=$(jq -cnS --arg attempt "$id" --arg manifest "$manifest" --arg key "$key" --arg plan "$plan" \
    '{schemaVersion:1,mode:"reddit-oauth-prepared",attemptId:$attempt,manifestSha256:$manifest,partitionKey:$key,planSha256:$plan}') || return 1
  [[ $(jq -cS . "$claim_file") == "$expected" ]] || return 1
  image=$(jq -er ".image" "$reddit_oauth_profile") || return 1
  reddit_oauth_launcher_completion_valid "$record_path" "$id" "$date" "$key" "$plan" "$claim" "$manifest" "$image" || return 1
  revoke_role && remove_container "social-posts-${id,,}" && role_closed "$id" && container_absent "social-posts-${id,,}" &&
    [[ ! -e $record_path/watchdog-fired && ! -L $record_path/watchdog-fired ]] || return 1
  if [[ $status == IMPORT_COMPLETED && -e $record_path/completion-proof ]]; then
    read -r -a previous_fields <<< "$line"
    if watchdog_inactive "$watchdog"; then
      reddit_oauth_previous_valid "$record_path" "$id" || return 1
    else
      reddit_oauth_previous_valid "$record_path" "$id" --armed || return 1
    fi
    proof=$(cat "$record_path/completion-proof") || return 1
    reddit_oauth_stop_after_proof "$record_path" "$id" "$watchdog" "$proof" || return 1
    reddit_oauth_previous_valid "$record_path" "$id" || return 1
    printf 'recovered\n'
    return 0
  fi
  # Closing is idempotent: an already closed admission is only read.
  result=$(reddit_oauth_close_admission_sql "$id" "$key" "$plan" "$manifest") || return 1
  result=$(psql_data "$result") || return 1
  [[ $result == closed && $(reddit_oauth_native_writer_verify) == verified ]] || return 1
  seal=$(reddit_oauth_receipt_verify "$id" "$key" "$plan" "$manifest" --existing) || return 1
  status=IMPORT_COMPLETED; kind=WRITES
  [[ $seal =~ ^[a-f0-9]{64}$ ]] || return 1
  printf -v terminal '%s mode=import-reddit-oauth-prepared date=%s artifact=%s import=%s plan_sha256=%s claim_sha256=%s manifest_sha256=%s' \
    "$status" "$date" "$artifact" "$key" "$plan" "$claim" "$manifest"
  reddit_oauth_publish_line "$record_path" state.next state "$terminal" || return 1
  state_sha=$(sha256sum "$record_path/state" | cut -d' ' -f1) || return 1
  launcher_sha=$(sha256sum "$record_path/launcher-finished" | cut -d' ' -f1) || return 1
  [[ $launcher_sha =~ ^[a-f0-9]{64}$ ]] || return 1
  proof="v1 kind=$kind sha256=$state_sha claim_sha256=$claim manifest_sha256=$manifest launcher_sha256=$launcher_sha seal_sha256=$seal"
  reddit_oauth_publish_line "$record_path" completion-proof.next completion-proof "$proof" || return 1
  reddit_oauth_stop_after_proof "$record_path" "$id" "$watchdog" "$proof" || return 1
  printf 'recovered\n'
}
