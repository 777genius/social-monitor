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
  local source=$1
  coordination_ticket=$(coordination_command claim --source "$source") || return $?
  [[ $coordination_ticket =~ ^[0-9a-f]{64}$ ]] || return 78
  # Durable intent precedes the native role/attempt/record mutations. A crash
  # after this point is UNKNOWN even when no OPEN is eventually observed.
  coordination_command intent --ticket "$coordination_ticket"
}

coordination_bind() {
  local source=$1 started_sha
  if [[ $source == main ]]; then
    started_sha=$unopened_sha
  else
    started_sha=$(sha256sum "$record/started-state" | cut -d' ' -f1) || return 78
  fi
  coordination_command bind --ticket "$coordination_ticket" --attempt "$id" \
    --started-sha256 "$started_sha" --artifact "$artifact"
}

coordination_finish() {
  [[ ${coordination_ticket:-} =~ ^[0-9a-f]{64}$ ]] || return 78
  # Called only after the original mode-specific terminal validator and native
  # close/container/watchdog checks. No return code alone is completion proof.
  coordination_command finish --ticket "$coordination_ticket" --attempt "$id"
}
