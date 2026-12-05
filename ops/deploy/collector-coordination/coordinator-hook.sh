# Sourced by the unchanged-argv native router; no new service/dispatcher.
# The offline planner prepends exact source-custody pins for every helper.
coordination_command() {
  coordination_source_pins || return 78
  /usr/bin/python3 -I -B /usr/local/lib/social-monitor/collector-coordination/coordinator.py \
    "$@" --caller-pid "$$"
}

coordination_enqueue() {
  local source=$1
  coordination_command enqueue --source "$source" >/dev/null
}

coordination_claim() {
  local source=$1 candidate
  coordination_ticket= coordination_phase= coordination_source= coordination_attempt=
  candidate=$(coordination_command claim --source "$source") || return $?
  [[ $candidate =~ ^[0-9a-f]{64}$ ]] || return 78
  # Durable intent precedes the native role/attempt/record mutations. A crash
  # after this point is UNKNOWN even when no OPEN is eventually observed.
  coordination_command intent --ticket "$candidate" || return $?
  coordination_ticket=$candidate coordination_phase=intent coordination_source=$source
}

coordination_bind() {
  local source=$1 started_sha
  [[ ${coordination_phase:-} == intent && ${coordination_source:-} == "$source" &&
     ${coordination_ticket:-} =~ ^[0-9a-f]{64}$ && -n ${id:-} && -n ${artifact:-} ]] || return 78
  # Consume intent locally even if bind has an unknown outcome; no replay.
  coordination_phase=
  if [[ $source == main ]]; then
    started_sha=${unopened_sha:-}
  else
    [[ -n ${record:-} ]] || return 78
    started_sha=$(sha256sum "$record/started-state") || return 78
    started_sha=${started_sha%% *}
  fi
  [[ $started_sha =~ ^[0-9a-f]{64}$ ]] || return 78
  coordination_command bind --ticket "$coordination_ticket" --attempt "$id" \
    --started-sha256 "$started_sha" --artifact "$artifact" || return $?
  coordination_phase=bound coordination_attempt=$id
}

coordination_finish() {
  [[ ${coordination_phase:-} == bound && ${coordination_ticket:-} =~ ^[0-9a-f]{64}$ &&
     -n ${id:-} && ${coordination_attempt:-} == "$id" ]] || return 78
  coordination_phase=
  # Called only after the original mode-specific terminal validator and native
  # close/container/watchdog checks. No return code alone is completion proof.
  coordination_command finish --ticket "$coordination_ticket" --attempt "$id"
}
