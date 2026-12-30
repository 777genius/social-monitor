import { test } from 'node:test';
import process from 'node:process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture() {
  return { schemaVersion: 1, artifactFormat: 'reader-summary-clean-real-day-collection-v1',
    generatedBy: 'npm run run:reader-summary-clean-real-day-collection',
    run: { collectionDate: '2026-12-19', startedAt: '2026-12-28T12:00:00.000Z', completedAt: '2026-12-28T12:01:00.000Z' },
    inputs: { database: 'local-postgres', scope: { tenantId: '00000000-0000-7000-8000-000000006101', workspaceId: '00000000-0000-7000-8000-000000006102' },
      providerKeys: ['reddit'], coverage: 'BEST_EFFORT_PARTIAL', targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z' } },
    blockingPassed: false, qualityGates: { noRawSecretFragments: true },
    model: { liveNetwork: true, liveNetworkProviderKeys: ['reddit'], durableSnapshotReuseProviderKeys: [], rawProviderPayloadPersistedInReport: false, rawPostTextPersistedInReport: false, rawProviderConfigPersistedInReport: false },
    targets: [{ providerKey: 'reddit', bindingFingerprint: '12345678', interestFingerprint: '87654321', workspaceFingerprint: '12345678' }],
    scans: [{ providerKey: 'reddit', bindingFingerprint: '12345678', status: 'succeeded', acquisitionMode: 'live_collection', fetched: 1, inserted: 1, projected: 1, skippedDuplicates: 0, observability: { rateLimitEventCount: 0 } }],
    targetWindow: { providerCounts: { reddit: 1 }, newestItemAtByProvider: { reddit: '2026-12-19T12:00:00.000Z' } } };
}
test('candidate proof validator rejects X, wrong scope, empty results, rate limit and full claims', () => {
  const directory = mkdtempSync(join(tmpdir(), 'reddit-proof-'));
  const path = join(directory, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
  const check = value => {
    writeFileSync(path, JSON.stringify(value));
    return spawnSync('bash', ['-c', 'source "$1"; reddit_best_effort_artifact "$2" "$3"', '_', 'ops/reddit-history-candidate/partial-artifact.sh', path, '2026-12-19']).status;
  };
  try {
    assert.equal(check(fixture()), 0);
    for (const mutate of [
      r => r.inputs.providerKeys.push('x-twitter'),
      r => { r.inputs.scope.workspaceId = 'other'; },
      r => { r.targetWindow.providerCounts.reddit = 0; },
      r => { r.scans[0].observability.rateLimitEventCount = 1; },
      r => { r.blockingPassed = true; },
      r => { r.qualityGates.noRawSecretFragments = false; },
      r => { r.scans[0].status = 'failed'; },
      r => { r.scans[0].inserted = 0; r.scans[0].projected = 0; },
      r => { r.scans[0].executionState = 'unknown'; },
      r => { r.run.collectionDate = '2026-12-18'; },
    ]) {
      const value = fixture(); mutate(value); assert.notEqual(check(value), 0);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('partial terminal proof binds exact state and artifact bytes and refuses tampering', () => {
  const directory = mkdtempSync(join(tmpdir(), 'reddit-terminal-'));
  const artifactDir = join(directory, 'collection-reddit-20261219-00000000-0000-4000-8000-000000000001');
  mkdirSync(artifactDir);
  const path = join(artifactDir, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
  const state = join(directory, 'state');
  const proof = join(directory, 'proof');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const artifactBytes = JSON.stringify(fixture());
  const stateBytes = `COMPLETED_PARTIAL mode=historical-reddit date=2026-12-19 artifact=${artifactDir.split('/').at(-1)} collector_exit=1 exit=0 before=1,1 after=2,2\n`;
  const verify = (receipt = true) => spawnSync('bash', ['-c', `${receipt ? 'reddit_receipt_verify() { [[ "$1 $2 $3 $4" == "00000000-0000-4000-8000-000000000001 2026-12-19 1 1" ]] && printf verified; }; ' : ''}source "$1"; source "$2"; reddit_best_effort_terminal_proof "$3" "$4" "$5" 2026-12-19`, '_', 'ops/reddit-history-candidate/partial-artifact.sh', 'ops/reddit-history-candidate/terminal-proof.sh', state, proof, path]).status;
  try {
    writeFileSync(path, artifactBytes); writeFileSync(state, stateBytes);
    writeFileSync(proof, `sha256=${hash(stateBytes)} artifact_sha256=${hash(artifactBytes)}\n`);
    assert.equal(verify(), 0);
    assert.notEqual(verify(false), 0, 'missing receipt verifier must fail closed');
    writeFileSync(path, `${artifactBytes} `); assert.notEqual(verify(), 0);
    writeFileSync(path, artifactBytes); writeFileSync(state, stateBytes.replace('exit=0', 'exit=1'));
    assert.notEqual(verify(), 0);
    for (const altered of [stateBytes.replace('after=2,2', 'after=1,1'),
      stateBytes.replace('after=2,2', 'after=0,2'), stateBytes.replace('after=2,2', 'after=2,1'),
      stateBytes.replace('after=2,2', 'after=1,2'), stateBytes.replace('after=2,2', 'after=9999999999999,2')]) {
      writeFileSync(state, altered); writeFileSync(proof, `sha256=${hash(altered)} artifact_sha256=${hash(artifactBytes)}\n`);
      assert.notEqual(verify(), 0);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('rendered host preclaim checks partial proof, closed role and same-day replay fence', () => {
  const directory = mkdtempSync(join(tmpdir(), 'reddit-preclaim-'));
  const record = join(directory, 'record'); mkdirSync(record);
  const artifactDir = join(directory, 'collection-reddit-20261219-00000000-0000-4000-8000-000000000001'); mkdirSync(artifactDir);
  const artifact = join(artifactDir, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
  const state = `COMPLETED_PARTIAL mode=historical-reddit date=2026-12-19 artifact=${artifactDir.split('/').at(-1)} collector_exit=1 exit=0 before=1,1 after=2,2\n`;
  const bytes = JSON.stringify(fixture());
  const hash = value => createHash('sha256').update(value).digest('hex');
  writeFileSync(artifact, bytes); writeFileSync(join(record, 'state'), state);
  writeFileSync(join(record, 'completion-proof'), `sha256=${hash(state)} artifact_sha256=${hash(bytes)}\n`);
  const candidate = '.operator-input/host-candidate/';
  const router = readFileSync(candidate + 'social-monitor-posts-once', 'utf8');
  const slot = router.slice(router.indexOf('slot_allows() {'), router.indexOf('prewrite_receipt_valid() {'));
  const preclaim = readFileSync(candidate + 'social-monitor-posts-history-preclaim.sh', 'utf8');
  const start = preclaim.indexOf('  if [[ ( ${#previous_fields[@]} -ne 8');
  const endLine = '  stop_watchdog "social-posts-wd-${previous_id#*-}" || posts_preclaim_refuse 811 PRIOR_HISTORY';
  const end = preclaim.indexOf(endLine, start);
  assert.ok(start >= 0 && end > start);
  const segment = preclaim.slice(start, end + endLine.length);
  const harness = `source "$1"; source "$2"; source "$3"; ${slot}\n` +
    'reddit_candidate_load_helpers() { source ops/reddit-history-candidate/terminal-proof.sh; reddit_native_writer_verify() { printf verified; }; }; ' +
    'artifact_path() { printf "%s\\n" "$ARTIFACT"; }; posts_preclaim_refuse() { exit 75; }; ' +
    'history_role_closed() { [[ "$ROLE_OK" == yes ]]; }; remove_container() { :; }; stop_watchdog() { :; }; sync() { :; }; ' +
    'previous="$RECORD"; previous_id=20261228T120000Z-00000000-0000-4000-8000-000000000001; mode=historical-reddit; day="$DAY"; ' +
    'read -ra previous_fields < "$previous/state"; ' + segment;
  const check = (day, role) => spawnSync('bash', ['-c', harness, '_',
    'ops/reddit-history-candidate/partial-artifact.sh', candidate + 'social-monitor-posts-provider-policy.sh', candidate + 'social-monitor-posts-historical-scope.sh'],
    { env: { ...process.env, ARTIFACT: artifact, RECORD: record, DAY: day, ROLE_OK: role } }).status;
  try {
    assert.equal(check('2026-12-20', 'yes'), 0);
    assert.equal(check('2026-12-19', 'yes'), 75);
    assert.equal(check('2026-12-20', 'no'), 75);
    writeFileSync(artifact, `${bytes} `);
    assert.equal(check('2026-12-20', 'yes'), 75);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('no-write proof requires an unchanged count and native fence', () => {
  const directory = mkdtempSync(join(tmpdir(), 'reddit-empty-terminal-'));
  const artifactDir = join(directory, 'collection-reddit-20261219-00000000-0000-4000-8000-000000000001');
  mkdirSync(artifactDir);
  const path = join(artifactDir, 'reader-summary-clean-real-day-collection.2026-12-19.v1.json');
  const state = join(directory, 'state'), proof = join(directory, 'proof');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const original = fixture(); original.scans[0].fetched = 0; original.scans[0].inserted = 0; original.scans[0].projected = 0;
  original.targetWindow = { providerCounts: {}, newestItemAtByProvider: {} };
  const stateBytes = `COMPLETED_NO_WRITES mode=historical-reddit date=2026-12-19 artifact=${artifactDir.split('/').at(-1)} collector_exit=1 exit=0 before=7,8 after=7,8\n`;
  const verify = (value, line = stateBytes, guard = true, hashOriginal = false) => {
    const bytes = JSON.stringify(value);
    writeFileSync(path, bytes); writeFileSync(state, line);
    writeFileSync(proof, `sha256=${hash(line)} artifact_sha256=${hash(hashOriginal ? JSON.stringify(original) : bytes)}\n`);
    return spawnSync('bash', ['-c', `${guard ? 'reddit_native_writer_verify() { printf verified; }; ' : 'reddit_receipt_verify() { printf verified; }; '}source "$1"; source "$2"; reddit_best_effort_no_write_terminal_proof "$3" "$4" "$5" 2026-12-19`, '_',
      'ops/reddit-history-candidate/partial-artifact.sh', 'ops/reddit-history-candidate/terminal-proof.sh', state, proof, path]).status;
  };
  try {
    assert.equal(verify(original), 0);
    const existing = structuredClone(original); existing.scans[0].fetched = 1; existing.scans[0].skippedDuplicates = 1;
    existing.targetWindow = fixture().targetWindow;
    assert.equal(verify(existing), 0);
    assert.notEqual(verify(original, stateBytes, false), 0);
    assert.notEqual(verify(original, stateBytes.replace('after=7,8', 'after=8,8')), 0);
    assert.notEqual(verify(original, stateBytes.replace('collector_exit=1', 'collector_exit=0')), 0);
    for (const mutate of [
      r => { r.scans[0].status = 'failed'; },
      r => { r.scans[0].executionState = 'unknown'; },
      r => { r.scans[0].inserted = 1; },
      r => { r.scans[0].observability.rateLimitEventCount = 1; },
      r => { r.inputs.providerKeys = ['x-twitter']; },
      r => { r.targetWindow.providerCounts = { 'x-twitter': 1 }; },
    ]) {
      const altered = structuredClone(original); mutate(altered); assert.notEqual(verify(altered), 0);
    }
    const tampered = structuredClone(original); tampered.scans[0].fetched = 2;
    assert.notEqual(verify(tampered, stateBytes, true, true), 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
