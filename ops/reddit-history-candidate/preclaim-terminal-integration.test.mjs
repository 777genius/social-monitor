import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('full sandbox preclaim refuses an inconsistent Reddit terminal before the next run', () => {
  const root = mkdtempSync(join(tmpdir(), 'TEST-reddit-preclaim-full-'));
  const id = '20261228T120000Z-00000000-0000-4000-8000-000000000001';
  const artifactName = 'collection-reddit-20261219-00000000-0000-4000-8000-000000000001';
  const record = join(root, 'posts-once', id), artifactDir = join(root, artifactName);
  mkdirSync(record, { recursive: true }); mkdirSync(artifactDir);
  const artifact = join(artifactDir, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
  let bytes = readFileSync('ops/reddit-history-candidate/fixture-report.json');
  const hash = input => createHash('sha256').update(input).digest('hex');
  writeFileSync(artifact, bytes);
  const writeState = after => {
    const text = `COMPLETED_PARTIAL mode=historical-reddit date=2026-12-19 artifact=${artifactName} collector_exit=1 exit=0 before=1,1 after=${after}\n`;
    writeFileSync(join(record, 'state'), text);
    writeFileSync(join(record, 'completion-proof'), `sha256=${hash(text)} artifact_sha256=${hash(bytes)}\n`);
  };
  const python = `import importlib.util, pathlib, sys
p=pathlib.Path('ops/reddit-history-candidate/render-preclaim-candidate.py')
s=importlib.util.spec_from_file_location('candidate',p); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
m.OUTPUT=pathlib.Path(sys.argv[1])/'rendered'; m.main()`;
  const created = spawnSync('python3', ['-B', '-c', python, root], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  const candidate = join(root, 'rendered'), preclaimPath = join(candidate, 'social-monitor-posts-history-preclaim.sh');
  const preclaim = readFileSync(preclaimPath, 'utf8');
  const router = readFileSync(join(candidate, 'social-monitor-posts-once'), 'utf8');
  const loaderStart = router.indexOf('reddit_candidate_load_helpers() {');
  const loaderEnd = router.indexOf('provider_policy=/usr/local/sbin/social-monitor-posts-provider-policy.sh', loaderStart);
  assert.ok(loaderStart >= 0 && loaderEnd > loaderStart);
  const helperDir = join(root, 'helpers'); mkdirSync(helperDir);
  for (const name of ['partial-artifact.sh', 'terminal-proof.sh', 'native-writer-guard.sh']) {
    writeFileSync(join(helperDir, name), readFileSync(join('ops/reddit-history-candidate', name)));
  }
  const loader = router.slice(loaderStart, loaderEnd).replace('/usr/local/lib/social-monitor/reddit-history', helperDir);
  const start = router.indexOf('slot_allows() {'), end = router.indexOf('prewrite_receipt_valid() {', start);
  assert.ok(start >= 0 && end > start);
  const harness = `stat() { if [[ "$2" == '%u:%g:%a' ]]; then printf '0:0:755'; else printf '0:0:644:1'; fi; }; ` +
    `source "$1"; source "$2"; ${loader}\n${router.slice(start, end)}\n` +
    'psql_data() { [[ "$RECEIPT_OK" == yes && "$1" == *"WITH guard AS"* ]] && printf verified; }; ' +
    'reddit_receipt_verify() { [[ "$RECEIPT_OK" == yes && "$1 $2 $3 $4" == "00000000-0000-4000-8000-000000000001 2026-12-19 1 1" ]] && printf verified; }; ' +
    'artifact_path() { printf "%s\\n" "$FIXTURE_ARTIFACT"; }; posts_preclaim_refuse() { exit 75; }; ' +
    'history_role_closed() { [[ "$ROLE_OK" == yes ]]; }; remove_container() { :; }; stop_watchdog() { :; }; sync() { :; }; ' +
    'state="$FIXTURE_ROOT"; mode=historical-reddit; day="$TARGET_DAY"; source "$3"';
  const check = (day = '2026-12-20', role = 'yes', receipt = 'yes') => spawnSync('bash', ['-c', harness, '_',
    join(candidate, 'social-monitor-posts-provider-policy.sh'), join(candidate, 'social-monitor-posts-historical-scope.sh'), preclaimPath],
  { env: { ...process.env, FIXTURE_ROOT: root, FIXTURE_ARTIFACT: artifact, TARGET_DAY: day, ROLE_OK: role, RECEIPT_OK: receipt } }).status;
  try {
    writeState('2,2'); assert.equal(check(), 0);
    assert.equal(check('2026-12-19'), 75);
    assert.equal(check('2026-12-20', 'no'), 75);
    assert.equal(check('2026-12-20', 'yes', 'no'), 75);
    const helper = join(helperDir, 'terminal-proof.sh'), original = readFileSync(helper);
    writeFileSync(helper, Buffer.concat([original, Buffer.from('\n# altered\n')]));
    assert.equal(check(), 75);
    writeFileSync(helper, original);
    writeState('1,1'); assert.equal(check(), 75);
    const empty = JSON.parse(bytes.toString());
    empty.scans[0].fetched = 0; empty.scans[0].inserted = 0; empty.scans[0].projected = 0;
    empty.targetWindow = { providerCounts: {}, newestItemAtByProvider: {} };
    bytes = Buffer.from(JSON.stringify(empty)); writeFileSync(artifact, bytes);
    const emptyState = `COMPLETED_NO_WRITES mode=historical-reddit date=2026-12-19 artifact=${artifactName} collector_exit=1 exit=0 before=1,1 after=1,1\n`;
    const writeEmpty = (text) => {
      writeFileSync(join(record, 'state'), text);
      writeFileSync(join(record, 'completion-proof'), `sha256=${hash(text)} artifact_sha256=${hash(bytes)}\n`);
    };
    writeEmpty(emptyState); assert.equal(check(), 0);
    assert.equal(check('2026-12-19'), 75);
    assert.equal(check('2026-12-20', 'no'), 75);
    assert.equal(check('2026-12-20', 'yes', 'no'), 75);
    writeEmpty(emptyState.replace('mode=historical-reddit', 'mode=historical-x-late')); assert.equal(check(), 75);
    writeEmpty(emptyState.replace('collector_exit=1', 'collector_exit=0')); assert.equal(check(), 75);
    writeEmpty(emptyState.replace('after=1,1', 'after=2,1')); assert.equal(check(), 75);
    const emptyGuard = `    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers &&
      declare -F reddit_best_effort_no_write_terminal_proof >/dev/null &&
      reddit_best_effort_no_write_terminal_proof "$previous/state" "$previous/completion-proof" "$previous_path" "$previous_day" || posts_preclaim_refuse "$LINENO" PRIOR_HISTORY
`;
    assert.equal(preclaim.split(emptyGuard).length, 2);
    writeFileSync(preclaimPath, preclaim.replace(emptyGuard, '    :\n'));
    assert.equal(check(), 0, 'the regression must detect the omitted no-write proof');
    writeFileSync(preclaimPath, preclaim);
    bytes = readFileSync('ops/reddit-history-candidate/fixture-report.json'); writeFileSync(artifact, bytes);
    writeState('1,1');
    const guard = `  if [[ $previous_mode == historical-reddit && \${previous_fields[0]} != COMPLETED_NO_WRITES ]]; then
    declare -F reddit_candidate_load_helpers >/dev/null && reddit_candidate_load_helpers &&
      declare -F reddit_best_effort_terminal_proof >/dev/null &&
      reddit_best_effort_terminal_proof "$previous/state" "$previous/completion-proof" "$previous_path" "$previous_day" || posts_preclaim_refuse "$LINENO" PRIOR_HISTORY
  fi
`;
    assert.equal(preclaim.split(guard).length, 2);
    writeFileSync(preclaimPath, preclaim.replace(guard, ''));
    assert.equal(check(), 0, 'the regression must detect the omitted terminal proof');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
