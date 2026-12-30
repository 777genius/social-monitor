"""Produce a deliberately non-deployable, hash-pinned host policy candidate.

The router remains fail-closed. No production path is modified or consumed.
"""
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / '.operator-input/usr/local/sbin'
OUTPUT = ROOT / '.operator-input/host-candidate'
PINS = {
    'social-monitor-posts-once': '52877564ae27b32a253f842e6afc7d70c13e70740f06f09ee69550bb7eb73b1b',
    'social-monitor-posts-history-preclaim.sh': '294531377ce6a828d7da36d27675afc7dfe3289f1a7112882dfb7cf80a512c49',
    'social-monitor-posts-provider-policy.sh': '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43',
    'social-monitor-posts-historical-scope.sh': '0c7ce1cf46e8b9391c43b150fafa05b859e49498f37a6f144bfe6a6886218f17',
}


def replace_exact(text, old, new, count=1):
    if text.count(old) != count:
        raise ValueError('source anchor changed')
    return text.replace(old, new)


def protect_unknown_current_execution(policy):
    """Compose the current-slot ambiguity guard with the Reddit-only policy."""
    comment = '# Exact-day provider artifact validation shared by run and reconciliation.\n'
    helper = '''known_execution_states() {
  [[ -f $1 && ! -L $1 ]] || return 1
  jq -e 'type == "object" and ((.scans | type) == "array") and
    all(.scans[]; type == "object" and (has("executionState") | not))' "$1" >/dev/null 2>&1
}
'''
    policy = replace_exact(policy, comment, comment + helper)
    local = '  local artifact_mode=$1 artifact_day=$2 artifact_name=$3 coverage=${4:-full} expected artifact_path\n'
    gate = '''  if [[ $artifact_mode == current-slot ]]; then
    artifact_path=$(artifact_path "$artifact_name" "$artifact_day") || return 1
    known_execution_states "$artifact_path" || return 1
  fi
'''
    policy = replace_exact(policy, local, local + gate, 2)
    partial = '  local path=$1 day=$2 mode=$3 expected\n  [[ -f $path && ! -L $path ]] || return 1\n'
    policy = replace_exact(policy, partial, partial +
        '  if [[ $mode == current-slot ]]; then known_execution_states "$path" || return 1; fi\n')
    return policy


def protect_reddit_terminal(preclaim):
    old = '( $previous_mode == historical-hn-rss || $previous_mode == historical-reddit-x || $previous_mode == historical-x-late )'
    new = '( $previous_mode == historical-hn-rss || $previous_mode == historical-reddit-x || $previous_mode == historical-x-late || $previous_mode == historical-reddit )'
    preclaim = replace_exact(preclaim, old, new, 3)
    preclaim = replace_exact(preclaim,
        '${previous_fields[0]} != COMPLETED_VALIDATED && ${previous_fields[0]} != COMPLETED_PARTIAL',
        '${previous_fields[0]} != COMPLETED_VALIDATED && ${previous_fields[0]} != COMPLETED_PARTIAL && ${previous_fields[0]} != COMPLETED_NO_WRITES')
    preclaim = replace_exact(preclaim,
        '        ${previous_fields[5]} != exit=0 || ${previous_fields[6]} != before=* ||',
        '        ( ${previous_fields[0]} == COMPLETED_NO_WRITES && ( ${previous_fields[1]} != mode=historical-reddit || ${previous_fields[4]} != collector_exit=1 ) ) ||\n'
        '        ${previous_fields[5]} != exit=0 || ${previous_fields[6]} != before=* ||')
    preclaim = replace_exact(preclaim,
        '&& ${previous_fields[0]} == COMPLETED_PARTIAL ) ) ]] || posts_preclaim_refuse 778 PRIOR_HISTORY',
        '&& ${previous_fields[0]} == COMPLETED_PARTIAL ) ||\n'
        '         ( $previous_mode == historical-reddit && ${previous_fields[0]} == COMPLETED_NO_WRITES ) ) ]] || posts_preclaim_refuse 778 PRIOR_HISTORY')
    preclaim = replace_exact(preclaim,
        '&& ${previous_fields[0]} == COMPLETED_PARTIAL ]]; then\n    previous_artifact_hash=',
        '&& ( ${previous_fields[0]} == COMPLETED_PARTIAL || ( $previous_mode == historical-reddit && ${previous_fields[0]} == COMPLETED_NO_WRITES ) ) ]]; then\n    previous_artifact_hash=')
    preclaim = replace_exact(preclaim,
        '  if [[ ${previous_fields[0]} == COMPLETED_PARTIAL && ${previous_fields[4]} == collector_exit=0 ]]; then\n',
        '  if [[ ${previous_fields[0]} == COMPLETED_NO_WRITES && $previous_mode == historical-reddit ]]; then\n'
        '    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers &&\n'
        '      declare -F reddit_best_effort_no_write_terminal_proof >/dev/null &&\n'
        '      reddit_best_effort_no_write_terminal_proof "$previous/state" "$previous/completion-proof" "$previous_path" "$previous_day" || posts_preclaim_refuse "$LINENO" PRIOR_HISTORY\n'
        '  elif [[ ${previous_fields[0]} == COMPLETED_PARTIAL && ${previous_fields[4]} == collector_exit=0 ]]; then\n')
    anchor = '  if [[ ${previous_fields[0]} == COMPLETED_NO_WRITES && $previous_mode == historical-reddit ]]; then\n'
    guard = '''  if [[ $previous_mode == historical-reddit && ${previous_fields[0]} != COMPLETED_NO_WRITES ]]; then
    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers &&
      declare -F reddit_best_effort_terminal_proof >/dev/null &&
      reddit_best_effort_terminal_proof "$previous/state" "$previous/completion-proof" "$previous_path" "$previous_day" || posts_preclaim_refuse "$LINENO" PRIOR_HISTORY
  fi
'''
    return replace_exact(preclaim, anchor, guard + anchor)


def reddit_helper_loader():
    files = ('partial-artifact.sh', 'terminal-proof.sh', 'native-writer-guard.sh')
    hashes = {}
    for name in files:
        path = ROOT / 'ops/reddit-history-candidate' / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('unsafe candidate helper')
        hashes[name] = sha256(path.read_bytes()).hexdigest()
    return '''reddit_candidate_load_helpers() {
  local dir=/usr/local/lib/social-monitor/reddit-history helper
  [[ -d $dir && ! -L $dir && $(stat -c '%u:%g:%a' "$dir") == 0:0:755 ]] || return 1
''' + ''.join(
        f'''  helper="$dir/{name}"
  [[ -f $helper && ! -L $helper && $(stat -c '%u:%g:%a:%h' "$helper") == 0:0:644:1 &&
     $(sha256sum "$helper" | cut -d' ' -f1) == {hashes[name]} ]] || return 1
  source "$helper" || return 1
''' for name in files) + '''}
'''


def prepare_reddit_cleanup(router):
    """Render cleanup behavior for fixtures; the mode entry remains disabled."""
    start = router.index('cleanup() {\n')
    end = router.index('\ntrap cleanup EXIT', start)
    cleanup = router[start:end]
    old = '( $mode == historical-hn-rss || $mode == historical-reddit-x || $mode == historical-x-late )'
    new = '( $mode == historical-hn-rss || $mode == historical-reddit-x || $mode == historical-x-late || $mode == historical-reddit )'
    cleanup = replace_exact(cleanup, old, new, 6)
    anchor = '  if [[ $mode == current-slot ]]; then\n    # A collection crossing a UTC slot, day or credential cutoff needs review.\n'
    guard = '''  if [[ $mode == historical-reddit && $artifact_partial -eq 0 ]]; then
    reddit_candidate_load_helpers && reddit_best_effort_counts_proof "$path" "$day" "$before" "$after" &&
      reddit_best_effort_scoped_proof "$path" "$day" || artifact_partial=1
  fi
'''
    cleanup = replace_exact(cleanup, anchor, guard + anchor)
    # Accept a no-write terminal only after native role/container closure,
    # stable artifact bytes, exact count equality and the exclusive writer proof.
    cleanup = replace_exact(cleanup,
        '  role_safe=1 container_absent=1 artifact_valid=1 artifact_partial=1 slot_safe=1\n',
        '  role_safe=1 container_absent=1 artifact_valid=1 artifact_partial=1 artifact_no_write=1 slot_safe=1\n')
    no_write = '''  if [[ $mode == historical-reddit && $collector_quiesced -eq 1 && $collector_rc -eq 1 &&
        $launcher_rc -eq 1 && $rc -eq 1 && $role_safe -eq 0 && $container_absent -eq 0 &&
        $after_rc -eq 0 && $before =~ ^[0-9]+,[0-9]+$ && $after == "$before" &&
        $artifact_hash_before =~ ^[0-9a-f]{64}$ && $artifact_hash_after == "$artifact_hash_before" ]]; then
    reddit_candidate_load_helpers && reddit_best_effort_no_write_artifact "$path" "$day" &&
      [[ $(reddit_native_writer_verify) == verified ]] && artifact_no_write=0
  fi
'''
    cleanup = replace_exact(cleanup, anchor, no_write + anchor)
    branch = '  elif [[ ( $mode == current-slot || ( $mode == historical-hn-rss'
    no_write_branch = '''  elif [[ $mode == historical-reddit && $collector_quiesced -eq 1 && $collector_rc -eq 1 &&
          $launcher_rc -eq 1 && $rc -eq 1 && $artifact_no_write -eq 0 ]]; then
    rc=0
    state_name=COMPLETED_NO_WRITES
'''
    cleanup = replace_exact(cleanup, branch, no_write_branch + branch)
    cleanup = replace_exact(cleanup,
        '( $state_name == COMPLETED_VALIDATED || $state_name == COMPLETED_PARTIAL )',
        '( $state_name == COMPLETED_VALIDATED || $state_name == COMPLETED_PARTIAL || $state_name == COMPLETED_NO_WRITES )', 2)
    cleanup = replace_exact(cleanup,
        '&& $state_name == COMPLETED_PARTIAL ) ]]; then\n      path=$(artifact_path',
        '&& ( $state_name == COMPLETED_PARTIAL || ( $mode == historical-reddit && $state_name == COMPLETED_NO_WRITES ) ) ) ]]; then\n      path=$(artifact_path')
    return router[:start] + cleanup + router[end:]


def main():
    original = {}
    for name, pin in PINS.items():
        path = SOURCE / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('unsafe source')
        data = path.read_bytes()
        if sha256(data).hexdigest() != pin:
            raise ValueError('source pin changed')
        original[name] = data.decode()
    router = replace_exact(original['social-monitor-posts-once'],
        '  historical-hn-rss)\n',
        '  historical-reddit) echo "SANDBOX_CANDIDATE_NOT_QUALIFIED" >&2; exit 78 ;;\n  historical-hn-rss)\n')
    router = replace_exact(router, 'provider_policy=/usr/local/sbin/social-monitor-posts-provider-policy.sh\n',
        reddit_helper_loader() + 'provider_policy=/usr/local/sbin/social-monitor-posts-provider-policy.sh\n')
    router = replace_exact(router, '  if [[ $mode != current-slot ]]; then\n',
        '  if [[ $mode == historical-reddit && $old_mode == historical-reddit && $old_day == "$day" ]]; then return 1; fi\n'
        '  if [[ $mode != current-slot ]]; then\n')
    router = prepare_reddit_cleanup(router)
    policy = replace_exact(protect_unknown_current_execution(original['social-monitor-posts-provider-policy.sh']),
        '  if [[ $artifact_mode == historical-x-late ]]; then\n',
        '  if [[ $artifact_mode == historical-reddit ]]; then\n'
        '    [[ $coverage == partial ]] || return 1\n'
        '    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers || return 1\n'
        '    artifact_path=$(artifact_path "$artifact_name" "$artifact_day") || return 1\n'
        '    reddit_best_effort_artifact "$artifact_path" "$artifact_day"; return $?\n'
        '  fi\n  if [[ $artifact_mode == historical-x-late ]]; then\n')
    preclaim = protect_reddit_terminal(original['social-monitor-posts-history-preclaim.sh'])
    scope = replace_exact(original['social-monitor-posts-historical-scope.sh'],
        '    historical-reddit-x) want=\'["reddit","x-twitter"]\' ;;\n',
        '    historical-reddit-x) want=\'["reddit","x-twitter"]\' ;;\n'
        '    historical-reddit) want=\'["reddit"]\' ;;\n')
    OUTPUT.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name, text in {
        'social-monitor-posts-once': router,
        'social-monitor-posts-provider-policy.sh': policy,
        'social-monitor-posts-history-preclaim.sh': preclaim,
        'social-monitor-posts-historical-scope.sh': scope,
    }.items():
        path = OUTPUT / name
        if path.exists() or path.is_symlink():
            raise ValueError('candidate already exists; do not overwrite')
        path.write_text(text)
        path.chmod(0o600)
        print(name, sha256(text.encode()).hexdigest())


if __name__ == '__main__':
    main()
