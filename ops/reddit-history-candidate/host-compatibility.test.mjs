import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const root = '.operator-input/usr/local/sbin/';
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

test('the exact production provider policy refuses the proposed Reddit-only partial mode', () => {
  const policy = `${root}social-monitor-posts-provider-policy.sh`;
  assert.equal(sha256(policy), '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43');
  // The mode/coverage guard runs before the policy tries any production path.
  const result = execFileSync('bash', ['-c', 'source "$1"; if valid_artifact historical-reddit 2026-12-19 fixture partial; then exit 90; else exit 0; fi', '_', policy]);
  assert.equal(result.toString(), '');
});

test('router, preclaim and fence snapshots have the observed immutable hashes', () => {
  const hashes = {
    'social-monitor-posts-once': '52877564ae27b32a253f842e6afc7d70c13e70740f06f09ee69550bb7eb73b1b',
    'social-monitor-posts-history-preclaim.sh': '294531377ce6a828d7da36d27675afc7dfe3289f1a7112882dfb7cf80a512c49',
    'social-monitor-posts-generation-fence': 'a1c49b8fe3e3daf4de49be4ca9d8dcae6beaa3f202b87a03343680f25960b8f2',
  };
  for (const [file, hash] of Object.entries(hashes)) assert.equal(sha256(root + file), hash);
});

test('the exact prior-receipt mode gate rejects an unknown Reddit-only terminal', () => {
  const source = readFileSync(`${root}social-monitor-posts-history-preclaim.sh`, 'utf8');
  const gate = source.split('\n').find(line => line.includes('posts_preclaim_refuse 770 PRIOR_HISTORY'));
  assert.ok(gate?.startsWith('  [[ $previous_mode == current'));
  const check = mode => execFileSync('bash', ['-c',
    `posts_preclaim_refuse() { exit 75; }; previous_mode="$1"; ${gate}; exit 0`, '_', mode],
    { encoding: 'utf8', stdio: 'pipe' });
  assert.doesNotThrow(() => check('historical-reddit-x'));
  assert.throws(() => check('historical-reddit'), error => error.status === 75);
});

test('rendered changes preserve original branches and router refuses unqualified mode', () => {
  const candidate = '.operator-input/host-candidate/';
  const original = name => readFileSync(root + name, 'utf8');
  const rendered = name => readFileSync(candidate + name, 'utf8');
  const replaceExactly = (text, oldValue, newValue = '', count = 1) => {
    assert.equal(text.split(oldValue).length - 1, count, `unexpected source delta: ${oldValue.slice(0, 70)}`);
    return text.replaceAll(oldValue, newValue);
  };
  const routerLine = '  historical-reddit) echo "SANDBOX_CANDIDATE_NOT_QUALIFIED" >&2; exit 78 ;;\n';
  let router = replaceExactly(rendered('social-monitor-posts-once'), routerLine);
  const loaderStart = router.indexOf('reddit_candidate_load_helpers() {');
  const loaderEnd = router.indexOf('provider_policy=/usr/local/sbin/social-monitor-posts-provider-policy.sh', loaderStart);
  assert.ok(loaderStart >= 0 && loaderEnd > loaderStart);
  router = router.slice(0, loaderStart) + router.slice(loaderEnd);
  router = replaceExactly(router, '  if [[ $mode == historical-reddit && $old_mode == historical-reddit && $old_day == "$day" ]]; then return 1; fi\n');
  // Cleanup's exact reversible delta is verified by cleanup-terminal-integration.
  const section = (text, first, last) => {
    const start = text.indexOf(first), end = text.indexOf(last, start);
    assert.ok(start >= 0 && end > start); return { start, end };
  };
  const candidateCleanup = section(router, 'cleanup() {\n', '\ntrap cleanup EXIT');
  const originalRouter = original('social-monitor-posts-once');
  const originalCleanup = section(originalRouter, 'cleanup() {\n', '\ntrap cleanup EXIT');
  router = router.slice(0, candidateCleanup.start) + originalRouter.slice(originalCleanup.start, originalCleanup.end) + router.slice(candidateCleanup.end);
  assert.equal(router, originalRouter);
  const scopeLine = '    historical-reddit) want=\'["reddit"]\' ;;\n';
  assert.equal(replaceExactly(rendered('social-monitor-posts-historical-scope.sh'), scopeLine), original('social-monitor-posts-historical-scope.sh'));
  let policy = rendered('social-monitor-posts-provider-policy.sh');
  const helper = `known_execution_states() {
  [[ -f $1 && ! -L $1 ]] || return 1
  jq -e 'type == "object" and ((.scans | type) == "array") and
    all(.scans[]; type == "object" and (has("executionState") | not))' "$1" >/dev/null 2>&1
}
`;
  const currentGate = `  if [[ $artifact_mode == current-slot ]]; then
    artifact_path=$(artifact_path "$artifact_name" "$artifact_day") || return 1
    known_execution_states "$artifact_path" || return 1
  fi
`;
  const redditGate = `  if [[ $artifact_mode == historical-reddit ]]; then
    [[ $coverage == partial ]] || return 1
    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers || return 1
    artifact_path=$(artifact_path "$artifact_name" "$artifact_day") || return 1
    reddit_best_effort_artifact "$artifact_path" "$artifact_day"; return $?
  fi
`;
  policy = replaceExactly(policy, helper);
  policy = replaceExactly(policy, currentGate, '', 2);
  policy = replaceExactly(policy, redditGate);
  policy = replaceExactly(policy, '  if [[ $mode == current-slot ]]; then known_execution_states "$path" || return 1; fi\n');
  assert.equal(policy, original('social-monitor-posts-provider-policy.sh'));
  let preclaim = rendered('social-monitor-posts-history-preclaim.sh');
  preclaim = replaceExactly(preclaim,
    '${previous_fields[0]} != COMPLETED_VALIDATED && ${previous_fields[0]} != COMPLETED_PARTIAL && ${previous_fields[0]} != COMPLETED_NO_WRITES',
    '${previous_fields[0]} != COMPLETED_VALIDATED && ${previous_fields[0]} != COMPLETED_PARTIAL');
  preclaim = replaceExactly(preclaim,
    '        ( ${previous_fields[0]} == COMPLETED_NO_WRITES && ( ${previous_fields[1]} != mode=historical-reddit || ${previous_fields[4]} != collector_exit=1 ) ) ||\n');
  preclaim = replaceExactly(preclaim,
    '&& ${previous_fields[0]} == COMPLETED_PARTIAL ) ||\n         ( $previous_mode == historical-reddit && ${previous_fields[0]} == COMPLETED_NO_WRITES ) ) ]] || posts_preclaim_refuse 778 PRIOR_HISTORY',
    '&& ${previous_fields[0]} == COMPLETED_PARTIAL ) ) ]] || posts_preclaim_refuse 778 PRIOR_HISTORY');
  preclaim = replaceExactly(preclaim,
    '&& ( ${previous_fields[0]} == COMPLETED_PARTIAL || ( $previous_mode == historical-reddit && ${previous_fields[0]} == COMPLETED_NO_WRITES ) ) ]]; then\n    previous_artifact_hash=',
    '&& ${previous_fields[0]} == COMPLETED_PARTIAL ]]; then\n    previous_artifact_hash=');
  const terminalGuard = `  if [[ $previous_mode == historical-reddit && ${'${previous_fields[0]}'} != COMPLETED_NO_WRITES ]]; then
    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers &&
      declare -F reddit_best_effort_terminal_proof >/dev/null &&
      reddit_best_effort_terminal_proof "$previous/state" "$previous/completion-proof" "$previous_path" "$previous_day" || posts_preclaim_refuse "$LINENO" PRIOR_HISTORY
  fi
`;
  const emptyGuard = `  if [[ ${'${previous_fields[0]}'} == COMPLETED_NO_WRITES && $previous_mode == historical-reddit ]]; then
    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers &&
      declare -F reddit_best_effort_no_write_terminal_proof >/dev/null &&
      reddit_best_effort_no_write_terminal_proof "$previous/state" "$previous/completion-proof" "$previous_path" "$previous_day" || posts_preclaim_refuse "$LINENO" PRIOR_HISTORY
  elif [[ ${'${previous_fields[0]}'} == COMPLETED_PARTIAL && ${'${previous_fields[4]}'} == collector_exit=0 ]]; then
`;
  preclaim = replaceExactly(preclaim, terminalGuard);
  preclaim = replaceExactly(preclaim, emptyGuard, '  if [[ ${previous_fields[0]} == COMPLETED_PARTIAL && ${previous_fields[4]} == collector_exit=0 ]]; then\n');
  preclaim = replaceExactly(preclaim, ' || $previous_mode == historical-reddit )', ' )', 3);
  assert.equal(preclaim, original('social-monitor-posts-history-preclaim.sh'));
  const source = rendered('social-monitor-posts-once');
  const start = source.indexOf('case "$mode" in');
  const end = source.indexOf('\nesac', start);
  assert.ok(start >= 0 && end > start);
  const modeCase = source.slice(start, end + '\nesac'.length);
  const result = spawnSync('bash', ['-c', `mode=historical-reddit; ${modeCase}`]);
  assert.equal(result.status, 78);
  assert.match(result.stderr.toString(), /SANDBOX_CANDIDATE_NOT_QUALIFIED/);
});
