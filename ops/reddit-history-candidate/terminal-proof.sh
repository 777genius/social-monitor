#!/usr/bin/env bash
# Supplemental evidence validation only. The existing fence must separately prove
# role closure, container absence, locking and watchdog shutdown.
# A sandbox verifier must bind the artifact UUID, date and claimed counts to a
# durable, scoped database receipt. No production verifier is installed yet.
reddit_best_effort_scoped_proof() {
  [[ $# == 2 ]] || return 1
  local path=$1 day=$2 directory name attempt claimed inserted projected verified
  [[ $day =~ ^2026-12-(19|2[0-6])$ ]] || return 1
  reddit_best_effort_artifact "$path" "$day" || return 1
  directory=${path%/*}; name=${directory##*/}
  [[ $name =~ ^collection-reddit-${day//-/}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$ ]] || return 1
  attempt=${BASH_REMATCH[1]}
  claimed=$(jq -er '[.scans[0].inserted, .scans[0].projected] | join(",")' "$path") || return 1
  [[ $claimed =~ ^([0-9]{1,12}),([0-9]{1,12})$ ]] || return 1
  inserted=${BASH_REMATCH[1]}; projected=${BASH_REMATCH[2]}
  if declare -F reddit_native_writer_verify >/dev/null; then
    # The native host admits a single protected writer for both shared tables.
    # Counts are checked separately; any changed native fence must refuse.
    verified=$(reddit_native_writer_verify) || return 1
  else
    # The transactional receipt path remains available to isolated fixtures.
    declare -F reddit_receipt_verify >/dev/null || return 1
    verified=$(reddit_receipt_verify "$attempt" "$day" "$inserted" "$projected") || return 1
  fi
  [[ $verified == verified ]]
}

reddit_best_effort_counts_proof() {
  [[ $# == 4 ]] || return 1
  local artifact_path=$1 day=$2 before=$3 after=$4 before_source before_feed after_source after_feed claimed inserted projected
  [[ $before =~ ^([0-9]{1,12}),([0-9]{1,12})$ ]] || return 1
  before_source=${BASH_REMATCH[1]}; before_feed=${BASH_REMATCH[2]}
  [[ $after =~ ^([0-9]{1,12}),([0-9]{1,12})$ ]] || return 1
  after_source=${BASH_REMATCH[1]}; after_feed=${BASH_REMATCH[2]}
  (( 10#$after_source >= 10#$before_source && 10#$after_feed >= 10#$before_feed &&
     (10#$after_source > 10#$before_source || 10#$after_feed > 10#$before_feed) )) || return 1
  reddit_best_effort_artifact "$artifact_path" "$day" || return 1
  claimed=$(jq -er '[.scans[0].inserted, .scans[0].projected] | join(",")' "$artifact_path") || return 1
  [[ $claimed =~ ^([0-9]{1,12}),([0-9]{1,12})$ ]] || return 1
  inserted=${BASH_REMATCH[1]}; projected=${BASH_REMATCH[2]}
  (( 10#$after_source - 10#$before_source >= 10#$inserted &&
     10#$after_feed - 10#$before_feed >= 10#$projected ))
}

reddit_best_effort_terminal_proof() {
  [[ $# == 4 ]] || return 1
  local state=$1 proof=$2 artifact_path=$3 day=$4 line state_hash artifact_hash artifact_name before after
  [[ $day =~ ^2026-12-(19|2[0-6])$ ]] || return 1
  [[ -f $state && ! -L $state && -f $proof && ! -L $proof ]] || return 1
  (( $(wc -l < "$state") == 1 && $(wc -l < "$proof") == 1 )) || return 1
  artifact_name=${artifact_path%/*}; artifact_name=${artifact_name##*/}
  [[ $artifact_name =~ ^collection-reddit-${day//-/}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || return 1
  line=$(cat "$state") || return 1
  [[ $line =~ ^COMPLETED_PARTIAL\ mode=historical-reddit\ date=$day\ artifact=$artifact_name\ collector_exit=1\ exit=0\ before=([0-9]{1,12}),([0-9]{1,12})\ after=([0-9]{1,12}),([0-9]{1,12})$ ]] || return 1
  before="${BASH_REMATCH[1]},${BASH_REMATCH[2]}"; after="${BASH_REMATCH[3]},${BASH_REMATCH[4]}"
  reddit_best_effort_counts_proof "$artifact_path" "$day" "$before" "$after" || return 1
  reddit_best_effort_scoped_proof "$artifact_path" "$day" || return 1
  state_hash=$(sha256sum "$state" | cut -d' ' -f1) || return 1
  artifact_hash=$(sha256sum "$artifact_path" | cut -d' ' -f1) || return 1
  [[ $(cat "$proof") == "sha256=$state_hash artifact_sha256=$artifact_hash" ]]
}

# A completed attempt with no new source or feed rows is partial evidence only.
# It requires the native exclusive-writer fence; no zero-row receipt is inferred.
reddit_best_effort_no_write_terminal_proof() {
  [[ $# == 4 ]] || return 1
  local state=$1 proof=$2 artifact_path=$3 day=$4 line artifact_name before after state_hash artifact_hash verified
  [[ $day =~ ^2026-12-(19|2[0-6])$ ]] || return 1
  [[ -f $state && ! -L $state && -f $proof && ! -L $proof ]] || return 1
  (( $(wc -l < "$state") == 1 && $(wc -l < "$proof") == 1 )) || return 1
  artifact_name=${artifact_path%/*}; artifact_name=${artifact_name##*/}
  [[ $artifact_name =~ ^collection-reddit-${day//-/}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || return 1
  line=$(cat "$state") || return 1
  [[ $line =~ ^COMPLETED_NO_WRITES\ mode=historical-reddit\ date=$day\ artifact=$artifact_name\ collector_exit=1\ exit=0\ before=([0-9]{1,12}),([0-9]{1,12})\ after=([0-9]{1,12}),([0-9]{1,12})$ ]] || return 1
  before="${BASH_REMATCH[1]},${BASH_REMATCH[2]}"; after="${BASH_REMATCH[3]},${BASH_REMATCH[4]}"
  [[ $before == "$after" ]] || return 1
  reddit_best_effort_no_write_artifact "$artifact_path" "$day" || return 1
  declare -F reddit_native_writer_verify >/dev/null || return 1
  verified=$(reddit_native_writer_verify) || return 1
  [[ $verified == verified ]] || return 1
  state_hash=$(sha256sum "$state" | cut -d' ' -f1) || return 1
  artifact_hash=$(sha256sum "$artifact_path" | cut -d' ' -f1) || return 1
  [[ $(cat "$proof") == "sha256=$state_hash artifact_sha256=$artifact_hash" ]]
}
