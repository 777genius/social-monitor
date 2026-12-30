import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('sandbox native cleanup publishes Reddit terminal only when closed evidence agrees', () => {
  const root = mkdtempSync(join(tmpdir(), 'TEST-reddit-cleanup-'));
  const artifactName = 'collection-reddit-20261219-00000000-0000-4000-8000-000000000001';
  const artifactDir = join(root, artifactName); mkdirSync(artifactDir);
  const artifact = join(artifactDir, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
  let bytes = readFileSync('ops/reddit-history-candidate/fixture-report.json');
  writeFileSync(artifact, bytes);
  const program = `import importlib.util, pathlib, sys
p=pathlib.Path('ops/reddit-history-candidate/render-preclaim-candidate.py')
s=importlib.util.spec_from_file_location('candidate',p); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
m.OUTPUT=pathlib.Path(sys.argv[1])/'rendered'; m.main()`;
  const created = spawnSync('python3', ['-B', '-c', program, root], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  const candidate = join(root, 'rendered');
  const router = readFileSync(join(candidate, 'social-monitor-posts-once'), 'utf8');
  const original = readFileSync('.operator-input/usr/local/sbin/social-monitor-posts-once', 'utf8');
  const section = (text, start, end) => {
    const a = text.indexOf(start), b = text.indexOf(end, a);
    assert.ok(a >= 0 && b > a); return text.slice(a, b);
  };
  const helperDir = join(root, 'helpers'); mkdirSync(helperDir);
  for (const name of ['partial-artifact.sh', 'terminal-proof.sh', 'native-writer-guard.sh']) {
    writeFileSync(join(helperDir, name), readFileSync(join('ops/reddit-history-candidate', name)));
  }
  const loader = section(router, 'reddit_candidate_load_helpers() {', 'provider_policy=/usr/local/sbin/social-monitor-posts-provider-policy.sh')
    .replace('/usr/local/lib/social-monitor/reddit-history', helperDir);
  const cleanup = section(router, 'cleanup() {\n', '\ntrap cleanup EXIT');
  const priorModes = '( $mode == historical-hn-rss || $mode == historical-reddit-x || $mode == historical-x-late )';
  const newModes = '( $mode == historical-hn-rss || $mode == historical-reddit-x || $mode == historical-x-late || $mode == historical-reddit )';
  const guard = `  if [[ $mode == historical-reddit && $artifact_partial -eq 0 ]]; then
    reddit_candidate_load_helpers && reddit_best_effort_counts_proof "$path" "$day" "$before" "$after" &&
      reddit_best_effort_scoped_proof "$path" "$day" || artifact_partial=1
  fi
`;
  const emptyGuard = `  if [[ $mode == historical-reddit && $collector_quiesced -eq 1 && $collector_rc -eq 1 &&
        $launcher_rc -eq 1 && $rc -eq 1 && $role_safe -eq 0 && $container_absent -eq 0 &&
        $after_rc -eq 0 && $before =~ ^[0-9]+,[0-9]+$ && $after == "$before" &&
        $artifact_hash_before =~ ^[0-9a-f]{64}$ && $artifact_hash_after == "$artifact_hash_before" ]]; then
    reddit_candidate_load_helpers && reddit_best_effort_no_write_artifact "$path" "$day" &&
      [[ $(reddit_native_writer_verify) == verified ]] && artifact_no_write=0
  fi
`;
  const emptyBranch = `  elif [[ $mode == historical-reddit && $collector_quiesced -eq 1 && $collector_rc -eq 1 &&
          $launcher_rc -eq 1 && $rc -eq 1 && $artifact_no_write -eq 0 ]]; then
    rc=0
    state_name=COMPLETED_NO_WRITES
`;
  assert.equal(cleanup.split(emptyGuard).length, 2);
  assert.equal(cleanup.split(emptyBranch).length, 2);
  assert.equal(cleanup.split(newModes).length - 1, 6);
  assert.equal(cleanup.split(guard).length, 2);
  const restored = cleanup.replaceAll(newModes, priorModes).replace(guard, '').replace(emptyGuard, '').replace(emptyBranch, '')
    .replace('artifact_partial=1 artifact_no_write=1 slot_safe=1', 'artifact_partial=1 slot_safe=1')
    .replaceAll('( $state_name == COMPLETED_VALIDATED || $state_name == COMPLETED_PARTIAL || $state_name == COMPLETED_NO_WRITES )',
      '( $state_name == COMPLETED_VALIDATED || $state_name == COMPLETED_PARTIAL )')
    .replace('&& ( $state_name == COMPLETED_PARTIAL || ( $mode == historical-reddit && $state_name == COMPLETED_NO_WRITES ) ) ) ]]; then',
      '&& $state_name == COMPLETED_PARTIAL ) ]]; then');
  assert.equal(restored, section(original, 'cleanup() {\n', '\ntrap cleanup EXIT'));
  let counter = 0;
  const run = (after, options = {}) => {
    const record = join(root, `record-${++counter}`); mkdirSync(record);
    const script = `stat() { if [[ "$2" == '%u:%g:%a' ]]; then printf '0:0:755'; else printf '0:0:644:1'; fi; }; ` +
      `source "$1"; ${loader}\n` +
      'reddit_receipt_verify() { [[ "$RECEIPT_OK" == yes && "$1 $2 $3 $4" == "00000000-0000-4000-8000-000000000001 2026-12-19 1 1" ]] && printf verified; }; ' +
      'artifact_path() { printf "%s\\n" "$FIXTURE_ARTIFACT"; }; ' +
      'revoke_role() { [[ "$ROLE_OK" == yes ]]; }; remove_container() { :; }; psql_data() { if [[ "$1" == *"WITH guard AS"* ]]; then [[ "$RECEIPT_OK" == yes ]] && printf verified; else printf "%s\\n" "$FIXTURE_AFTER"; fi; }; ' +
      'stop_watchdog() { : > "$FIXTURE_RECORD/watchdog-stopped"; }; sync() { :; }; ' +
      `mode=historical-reddit; day=2026-12-19; artifact=${artifactName}; record="$FIXTURE_RECORD"; ` +
      'name=fixture; watchdog_unit=fixture; collector_rc=1; collector_quiesced=1; before=1,1; slot_field=; ' +
      `${options.mutateNoWrite ? cleanup.replace('$after == "$before" &&', 'true &&') : options.mutate ? cleanup.replace(guard, '') : options.mutateScoped
        ? cleanup.replace(' &&\n      reddit_best_effort_scoped_proof "$path" "$day"', '') : cleanup}\nset +e; false; cleanup`;
    const result = spawnSync('bash', ['-c', script, '_', join(candidate, 'social-monitor-posts-provider-policy.sh')],
      { encoding: 'utf8', env: { ...process.env, FIXTURE_ARTIFACT: artifact, FIXTURE_RECORD: record,
        FIXTURE_AFTER: after, ROLE_OK: options.role ?? 'yes', RECEIPT_OK: options.receipt ?? 'yes' } });
    return { result, record };
  };
  try {
    const good = run('2,2'); assert.equal(good.result.status, 0, good.result.stderr);
    assert.match(readFileSync(join(good.record, 'state'), 'utf8'), /^COMPLETED_PARTIAL /);
    assert.equal(spawnSync('bash', ['-c', 'reddit_receipt_verify() { printf verified; }; source "$1"; source "$2"; reddit_best_effort_terminal_proof "$3" "$4" "$5" 2026-12-19', '_',
      'ops/reddit-history-candidate/partial-artifact.sh', 'ops/reddit-history-candidate/terminal-proof.sh',
      join(good.record, 'state'), join(good.record, 'completion-proof'), artifact]).status, 0);
    const empty = JSON.parse(bytes.toString());
    empty.scans[0].fetched = 0; empty.scans[0].inserted = 0; empty.scans[0].projected = 0;
    empty.targetWindow = { providerCounts: {}, newestItemAtByProvider: {} };
    writeFileSync(artifact, JSON.stringify(empty));
    const noWrites = run('1,1'); assert.equal(noWrites.result.status, 0, noWrites.result.stderr);
    assert.match(readFileSync(join(noWrites.record, 'state'), 'utf8'), /^COMPLETED_NO_WRITES /);
    assert.equal(spawnSync('bash', ['-c', 'reddit_native_writer_verify() { printf verified; }; source "$1"; source "$2"; reddit_best_effort_no_write_terminal_proof "$3" "$4" "$5" 2026-12-19', '_',
      'ops/reddit-history-candidate/partial-artifact.sh', 'ops/reddit-history-candidate/terminal-proof.sh',
      join(noWrites.record, 'state'), join(noWrites.record, 'completion-proof'), artifact]).status, 0);
    const emptyChanged = run('2,1'); assert.equal(emptyChanged.result.status, 1);
    const emptyNoGuard = run('1,1', { receipt: 'no' }); assert.equal(emptyNoGuard.result.status, 1);
    const emptyLostRole = run('1,1', { role: 'no' }); assert.equal(emptyLostRole.result.status, 1);
    const emptyUnknown = structuredClone(empty); emptyUnknown.scans[0].executionState = 'unknown';
    writeFileSync(artifact, JSON.stringify(emptyUnknown));
    assert.equal(run('1,1').result.status, 1);
    writeFileSync(artifact, JSON.stringify(empty));
    const emptyMutation = run('2,1', { mutateNoWrite: true });
    assert.equal(emptyMutation.result.status, 0, 'the negative control must detect the missing no-write count check');
    writeFileSync(artifact, bytes);
    const mismatch = run('1,1'); assert.equal(mismatch.result.status, 1);
    assert.match(readFileSync(join(mismatch.record, 'state'), 'utf8'), /^FAILED_POSSIBLE_WRITES /);
    assert.throws(() => readFileSync(join(mismatch.record, 'completion-proof')));
    assert.throws(() => readFileSync(join(mismatch.record, 'watchdog-stopped')));
    const unbound = run('2,2', { receipt: 'no' }); assert.equal(unbound.result.status, 1);
    assert.throws(() => readFileSync(join(unbound.record, 'completion-proof')));
    assert.throws(() => readFileSync(join(unbound.record, 'watchdog-stopped')));
    const lostRole = run('2,2', { role: 'no' }); assert.equal(lostRole.result.status, 1);
    assert.match(readFileSync(join(lostRole.record, 'state'), 'utf8'), /^UNRESOLVED /);
    const altered = JSON.parse(bytes); altered.scans[0].executionState = 'unknown';
    writeFileSync(artifact, JSON.stringify(altered));
    const unknown = run('2,2'); assert.equal(unknown.result.status, 1);
    writeFileSync(artifact, bytes);
    const helper = join(helperDir, 'terminal-proof.sh'), helperBytes = readFileSync(helper);
    writeFileSync(helper, Buffer.concat([helperBytes, Buffer.from('\n# altered\n')]));
    const badHelper = run('2,2'); assert.equal(badHelper.result.status, 1);
    assert.throws(() => readFileSync(join(badHelper.record, 'completion-proof')));
    assert.throws(() => readFileSync(join(badHelper.record, 'watchdog-stopped')));
    writeFileSync(helper, helperBytes);
    const mutation = run('1,1', { mutate: true });
    assert.equal(mutation.result.status, 0, 'the negative control must expose the missing count guard');
    const scopedMutation = run('2,2', { mutateScoped: true, receipt: 'no' });
    assert.equal(scopedMutation.result.status, 0, 'the negative control must expose the missing scoped guard');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
