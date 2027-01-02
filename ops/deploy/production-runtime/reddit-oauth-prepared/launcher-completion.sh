#!/usr/bin/env bash
# Sourced only by the pinned native router. A missing/ambiguous marker is UNKNOWN.
reddit_oauth_launcher_bind_start() {
  [[ $# == 2 ]] || return 1
  local record=$1 id=$2 expected
  [[ $id =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ &&
     -d $record && ! -L $record && -f $record/state && ! -L $record/state &&
     ! -e $record/launcher-start && ! -L $record/launcher-start &&
     ! -e $record/launcher-finished && ! -L $record/launcher-finished ]] || return 1
  expected=$(sha256sum "$record/state" | cut -d' ' -f1) || return 1
  [[ $expected =~ ^[0-9a-f]{64}$ ]] || return 1
  ( umask 077; set -C; cat "$record/state" > "$record/launcher-start" ) || return 1
  [[ $(sha256sum "$record/launcher-start" | cut -d' ' -f1) == "$expected" &&
     $(sha256sum "$record/state" | cut -d' ' -f1) == "$expected" ]] || return 1
  sync -f "$record/launcher-start" "$record" || return 1
  printf '%s' "$expected"
}

reddit_oauth_read_container_id() {
  [[ $# == 1 && -f $1 && ! -L $1 && $(stat -c '%u:%a:%h' "$1") == 0:600:1 &&
     $(wc -l < "$1") == 1 ]] || return 1
  local value
  value=$(cat "$1") || return 1
  [[ $value =~ ^[a-f0-9]{64}$ ]] || return 1
  printf '%s' "$value"
}

# Explicit daemon acknowledgements bind the sole create and start to the same
# immutable container ID. An uncertain request never publishes its next marker.
reddit_oauth_launcher_create_ack() {
  [[ $# == 4 ]] || return 1
  local record=$1 id=$2 started_sha=$3 container=$4 line
  [[ $started_sha =~ ^[0-9a-f]{64}$ && $container =~ ^[0-9a-f]{64}$ &&
     -f $record/launcher-start && ! -L $record/launcher-start &&
     $(sha256sum "$record/launcher-start" | cut -d' ' -f1) == "$started_sha" ]] || return 1
  line="v1 id=$id started_sha256=$started_sha container_id=$container"
  reddit_oauth_publish_line "$record" launcher-created.next launcher-created "$line"
}

reddit_oauth_launcher_start_ack() {
  [[ $# == 4 ]] || return 1
  local record=$1 id=$2 started_sha=$3 container=$4 line
  line="v1 id=$id started_sha256=$started_sha container_id=$container"
  [[ -f $record/launcher-created && ! -L $record/launcher-created &&
     $(stat -c '%u:%a:%h' "$record/launcher-created") == 0:600:1 &&
     $(wc -l < "$record/launcher-created") == 1 && $(cat "$record/launcher-created") == "$line" ]] || return 1
  reddit_oauth_publish_line "$record" launcher-started.next launcher-started "$line"
}

# The child is the daemon's explicit wait request, not docker-run's ambiguous
# exit status. Refuse transport errors, timeouts, nonterminal or changed ID.
reddit_oauth_launcher_wait() {
  [[ $# == 5 ]] || return 1
  local record=$1 id=$2 expected=$3 child=$4 container=$5 wait_rc status line observed
  [[ $child =~ ^[1-9][0-9]*$ && $expected =~ ^[0-9a-f]{64}$ && $container =~ ^[0-9a-f]{64}$ ]] || return 1
  wait "$child"; wait_rc=$?
  [[ $wait_rc == 0 && -f $record/launcher-wait-output && ! -L $record/launcher-wait-output &&
     $(stat -c '%u:%a:%h' "$record/launcher-wait-output") == 0:600:1 &&
     $(wc -l < "$record/launcher-wait-output") == 1 ]] || return 1
  status=$(cat "$record/launcher-wait-output") || return 1
  [[ $status == 0 || $status == 1 ]] || return 1
  line="v1 id=$id started_sha256=$expected container_id=$container"
  for marker in launcher-created launcher-started; do
    [[ -f $record/$marker && ! -L $record/$marker && $(stat -c '%u:%a:%h' "$record/$marker") == 0:600:1 &&
       $(wc -l < "$record/$marker") == 1 && $(cat "$record/$marker") == "$line" ]] || return 1
  done
  [[ -f $record/launcher-start && ! -L $record/launcher-start &&
     $(sha256sum "$record/launcher-start" | cut -d' ' -f1) == "$expected" &&
     -f $record/state && ! -L $record/state && $(sha256sum "$record/state" | cut -d' ' -f1) == "$expected" ]] || return 1
  ( umask 077; set -C; timeout --signal=TERM --kill-after=3s 15s docker inspect \
      --format '{{.Id}} {{.State.Status}} {{.State.ExitCode}}' "$container" \
      > "$record/launcher-inspect.stdout" 2> "$record/launcher-inspect.log" ) || return 1
  [[ -f $record/launcher-inspect.stdout && ! -L $record/launcher-inspect.stdout &&
     $(stat -c '%u:%a:%h' "$record/launcher-inspect.stdout") == 0:600:1 &&
     $(wc -l < "$record/launcher-inspect.stdout") == 1 ]] || return 1
  observed=$(cat "$record/launcher-inspect.stdout") || return 1
  [[ $observed == "$container exited $status" ]] || return 1
  ( umask 077; set -C; timeout --signal=TERM --kill-after=3s 15s docker logs "$container" > "$record/import.receipt" 2> "$record/collector.log" ) || return 1
  reddit_oauth_publish_line "$record" launcher-finished.next launcher-finished "$line collector_exit=$status" || return 1
  collector_rc=$status
  collector_quiesced=1
}

reddit_oauth_launcher_completion_valid() {
  [[ $# == 8 ]] || return 1
  local record=$1 id=$2 day=$3 key=$4 plan=$5 claim=$6 manifest=$7 image=$8 line expected start container ack
  local -a fields
  [[ $id =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ &&
     $day =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && $key =~ ^[0-9a-f]{64}$ &&
     $plan =~ ^[0-9a-f]{64}$ && $claim =~ ^[0-9a-f]{64}$ && $manifest =~ ^[0-9a-f]{64}$ &&
     $image =~ ^sha256:[0-9a-f]{64}$ &&
     -f $record/launcher-start && ! -L $record/launcher-start &&
     -f $record/launcher-finished && ! -L $record/launcher-finished &&
     $(stat -c '%u:%a:%h' "$record/launcher-start") == 0:600:1 &&
     $(stat -c '%u:%a:%h' "$record/launcher-finished") == 0:600:1 &&
     $(wc -l < "$record/launcher-start") == 1 && $(wc -l < "$record/launcher-finished") == 1 ]] || return 1
  start=$(cat "$record/launcher-start") || return 1
  read -r -a fields <<< "$start"
  [[ ${#fields[@]} == 12 && ${fields[0]} == STARTED && ${fields[1]} == mode=import-reddit-oauth-prepared &&
     ${fields[2]} == "date=$day" &&
     ${fields[3]} == "artifact=reddit-oauth-import-${day//-/}-${key:0:12}-${id#*-}" &&
     ${fields[4]} == "image=$image" && ${fields[5]} =~ ^before=[0-9]+,[0-9]+$ &&
     ${fields[6]} == "watchdog=social-posts-wd-${id#*-}" &&
     ${fields[7]} =~ ^credential_deadline=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ &&
     ${fields[8]} == "import=$key" && ${fields[9]} == "plan_sha256=$plan" &&
     ${fields[10]} == "claim_sha256=$claim" && ${fields[11]} == "manifest_sha256=$manifest" ]] || return 1
  expected=$(sha256sum "$record/launcher-start" | cut -d' ' -f1) || return 1
  line=$(cat "$record/launcher-finished") || return 1
  [[ $line =~ ^v1\ id=$id\ started_sha256=$expected\ container_id=([a-f0-9]{64})\ collector_exit=(0|1)$ ]] || return 1
  container=${BASH_REMATCH[1]}
  ack="v1 id=$id started_sha256=$expected container_id=$container"
  for marker in launcher-created launcher-started; do
    [[ -f $record/$marker && ! -L $record/$marker && $(stat -c '%u:%a:%h' "$record/$marker") == 0:600:1 &&
       $(wc -l < "$record/$marker") == 1 && $(cat "$record/$marker") == "$ack" ]] || return 1
  done
  sync -f "$record/launcher-start" "$record/launcher-created" "$record/launcher-started" "$record/launcher-finished" "$record"
}

# A partial .next file is never overwritten or followed. Recovery may resume an
# exact already-written line; any other retained bytes require investigation.
reddit_oauth_publish_line() {
  [[ $# == 4 ]] || return 1
  local record=$1 pending=$2 final=$3 line=$4 next="$1/$2" destination="$1/$3"
  [[ ( $pending == state.next && $final == state ) ||
     ( $pending == completion-proof.next && $final == completion-proof ) ||
     ( $pending == launcher-created.next && $final == launcher-created ) ||
     ( $pending == launcher-started.next && $final == launcher-started ) ||
     ( $pending == launcher-finished.next && $final == launcher-finished ) ]] || return 1
  [[ $line != *$'\n'* && $line != *$'\r'* && ! -L $next && ! -L $destination ]] || return 1
  if [[ -e $destination ]]; then
    [[ -f $destination && $(stat -c '%u:%a:%h' "$destination") == 0:600:1 ]] || return 1
    if [[ $final != state ]]; then
      [[ ! -e $next && $(wc -l < "$destination") == 1 && $(cat "$destination") == "$line" ]] || return 1
      sync -f "$destination" "$record"
      return
    fi
  fi
  if [[ -e $next ]]; then
    [[ -f $next && $(stat -c '%u:%a:%h' "$next") == 0:600:1 && $(wc -l < "$next") == 1 && $(cat "$next") == "$line" ]] || return 1
  else
    ( umask 077; set -C; printf '%s\n' "$line" > "$next" ) || return 1
  fi
  sync -f "$next" || return 1
  mv -f "$next" "$destination" || return 1
  sync -f "$destination" "$record"
}

# Only a durable, exact proof permits stopping the independent watchdog. Recheck
# closure and the fired marker after stop, including any queued service job.
reddit_oauth_stop_after_proof() {
  [[ $# == 4 ]] || return 1
  local record=$1 id=$2 watchdog=$3 proof=$4 path="$1/completion-proof"
  [[ -f $path && ! -L $path && $(stat -c '%u:%a:%h' "$path") == 0:600:1 &&
     $(wc -l < "$path") == 1 && $(cat "$path") == "$proof" &&
     ! -e $record/watchdog-fired && ! -L $record/watchdog-fired ]] || return 1
  role_closed "$id" && container_absent "social-posts-${id,,}" &&
    stop_watchdog "$watchdog" && watchdog_inactive "$watchdog" || return 1
  [[ ! -e $record/watchdog-fired && ! -L $record/watchdog-fired &&
     -f $path && ! -L $path && $(stat -c '%u:%a:%h' "$path") == 0:600:1 &&
     $(wc -l < "$path") == 1 && $(cat "$path") == "$proof" ]] &&
    role_closed "$id" && container_absent "social-posts-${id,,}" && sync -f "$path" "$record"
}
