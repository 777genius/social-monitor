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
  const routerLine = '  historical-reddit) echo "SANDBOX_CANDIDATE_NOT_QUALIFIED" >&2; exit 78 ;;\n';
  assert.equal(rendered('social-monitor-posts-once').replace(routerLine, ''), original('social-monitor-posts-once'));
  const scopeLine = '    historical-reddit) want=\'["reddit"]\' ;;\n';
  assert.equal(rendered('social-monitor-posts-historical-scope.sh').replace(scopeLine, ''), original('social-monitor-posts-historical-scope.sh'));
  const branch = '  if [[ $artifact_mode == historical-reddit ]]; then\n    [[ $coverage == partial ]] || return 1\n    artifact_path=$(artifact_path "$artifact_name" "$artifact_day") || return 1\n    reddit_best_effort_artifact "$artifact_path" "$artifact_day"; return $?\n  fi\n';
  assert.equal(rendered('social-monitor-posts-provider-policy.sh').replace(branch, ''), original('social-monitor-posts-provider-policy.sh'));
  const removed = rendered('social-monitor-posts-history-preclaim.sh').replaceAll(' || $previous_mode == historical-reddit )', ' )');
  assert.equal(removed, original('social-monitor-posts-history-preclaim.sh'));
  const source = rendered('social-monitor-posts-once');
  const start = source.indexOf('case "$mode" in');
  const end = source.indexOf('\nesac', start);
  assert.ok(start >= 0 && end > start);
  const modeCase = source.slice(start, end + '\nesac'.length);
  const result = spawnSync('bash', ['-c', `mode=historical-reddit; ${modeCase}`]);
  assert.equal(result.status, 78);
  assert.match(result.stderr.toString(), /SANDBOX_CANDIDATE_NOT_QUALIFIED/);
});
