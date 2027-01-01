# Candidate only. Not sourced by the installed router; no writer is admitted here.
# A later native integration must preserve UNKNOWN if any following step fails.
reddit_oauth_reserve_native_claim() {
  [[ $# == 5 && ${EUID:-$(id -u)} == 0 ]] || return 1
  local key=$1 plan=$2 manifest=$3 attempt=$4 dataset=$5 ledger="$state/reddit-oauth-qualified-journals" target pin
  [[ $key =~ ^[a-f0-9]{64}$ && $plan =~ ^[a-f0-9]{64}$ && $manifest =~ ^[a-f0-9]{64}$ && $dataset =~ ^[a-f0-9]{64}$ &&
     $attempt =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || return 1
  [[ $ledger == /var/lib/platform/social-monitor/collection/reddit-oauth-qualified-journals &&
     -d $ledger && ! -L $ledger && $(stat -c '%u:%g:%a' "$ledger") == 0:0:700 ]] || return 1
  "$fence" check-lock || return 1
  # A dataset is permanently bound to one manifest; repartitioning cannot
  # evade a previously consumed partition within that manifest.
  pin="$ledger/dataset-$dataset.manifest-pin"
  if [[ -e $pin || -L $pin ]]; then
    [[ -f $pin && ! -L $pin && $(stat -c '%u:%g:%a:%h' "$pin") == 0:0:600:1 &&
       $(cat "$pin") == "$manifest" ]] || return 1
  else
    ( umask 077; set -o noclobber; printf '%s\n' "$manifest" > "$pin" ) || return 1
    sync -f "$pin" "$ledger" || return 1
  fi
  target="$ledger/$key.native-claim"
  ( umask 077; set -o noclobber; printf 'id=%s plan_sha256=%s manifest_sha256=%s\n' "$attempt" "$plan" "$manifest" > "$target" ) || return 1
  # If sync or any later step fails, the existing claim remains consumed.
  sync -f "$target" "$ledger" || return 1
}

reddit_oauth_write_attempt_claim() {
  [[ $# == 5 && ${EUID:-$(id -u)} == 0 ]] || return 1
  local key=$1 plan=$2 manifest=$3 attempt=$4 dataset=$5 dir="$state/posts-once/$4/import-claim" target ledger="$state/reddit-oauth-qualified-journals" pin native
  [[ $key =~ ^[a-f0-9]{64}$ && $plan =~ ^[a-f0-9]{64}$ && $manifest =~ ^[a-f0-9]{64}$ && $dataset =~ ^[a-f0-9]{64}$ &&
     $attempt =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || return 1
  [[ $state == /var/lib/platform/social-monitor/collection && -d $ledger && ! -L $ledger && $(stat -c '%u:%g:%a' "$ledger") == 0:0:700 ]] || return 1
  [[ -d $dir && ! -L $dir && $(stat -c '%u:%g:%a' "$dir") == 0:0:700 ]] || return 1
  "$fence" check-lock || return 1
  pin="$ledger/dataset-$dataset.manifest-pin"; native="$ledger/$key.native-claim"
  [[ -f $pin && ! -L $pin && $(stat -c '%u:%g:%a:%h' "$pin") == 0:0:600:1 && $(cat "$pin") == "$manifest" &&
     -f $native && ! -L $native && $(stat -c '%u:%g:%a:%h' "$native") == 0:0:600:1 &&
     $(cat "$native") == "id=$attempt plan_sha256=$plan manifest_sha256=$manifest" ]] || return 1
  target="$dir/reddit-oauth-import-claim.json"
  ( umask 077; set -o noclobber; jq -cnS --arg key "$key" --arg plan "$plan" --arg manifest "$manifest" --arg attempt "$attempt" \
    '{schemaVersion:1,mode:"reddit-oauth-prepared",attemptId:$attempt,manifestSha256:$manifest,partitionKey:$key,planSha256:$plan}' > "$target" ) || return 1
  sync -f "$target" "$dir" || return 1
}
