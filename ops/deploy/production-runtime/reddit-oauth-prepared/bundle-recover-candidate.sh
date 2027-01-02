# Early recovery for an interrupted native Reddit OAuth bundle publication.
# Sourced by the pinned router before any of its own pin checks; returns 0
# without touching the route when no publication is pending.
reddit_oauth_bundle=/usr/local/lib/social-monitor/current-source-guard/reddit-oauth-bundle-install.py
reddit_oauth_bundle_sha=UNRENDERED_BUNDLE_INSTALLER_SHA256
reddit_oauth_bundle_recovery() {
  local entry pending=0
  for entry in /var/lib/platform/social-monitor/collection/reddit-oauth-install-*; do
    [[ -e $entry || -L $entry ]] || continue
    [[ -d $entry && ! -L $entry && $(stat -c '%u:%g:%a' "$entry") == 0:0:700 ]] || return 78
    if [[ -f $entry/COMMITTED && ! -L $entry/COMMITTED ]] ||
       [[ -f $entry/RECOVERED && ! -L $entry/RECOVERED ]]; then continue; fi
    pending=$((pending + 1)); reddit_oauth_bundle_pending=$entry
  done
  [[ $pending == 0 ]] && return 0
  [[ $pending == 1 ]] || return 78
  [[ -f $reddit_oauth_bundle && ! -L $reddit_oauth_bundle &&
     $(stat -c '%u:%g:%a:%h' "$reddit_oauth_bundle") == 0:0:600:1 &&
     $(sha256sum "$reddit_oauth_bundle" | cut -d' ' -f1) == "$reddit_oauth_bundle_sha" ]] || return 78
  local lock=/var/lib/platform/social-monitor/collection/.posts-once.lock fd
  { exec {fd}<>"$lock"; } 2>/dev/null || return 78
  if ! flock -n "$fd"; then exec {fd}>&-; return 0; fi
  exec {fd}>&-
  local rc=0
  python3 -I -S -B "$reddit_oauth_bundle" --recover-reddit "$reddit_oauth_bundle_pending" >/dev/null || rc=$?
  [[ $rc == 0 ]] || return "$rc"
  exec "$1" "${@:2}"
}
