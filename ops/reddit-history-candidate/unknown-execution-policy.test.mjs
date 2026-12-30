import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('Reddit candidate refuses unknown prior current-slot execution on every policy path', () => {
  const source = '.operator-input/usr/local/sbin/social-monitor-posts-provider-policy.sh';
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'),
    '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43');
  const program = `import importlib.util, pathlib, sys
p=pathlib.Path('ops/reddit-history-candidate/render-preclaim-candidate.py')
s=importlib.util.spec_from_file_location('candidate',p); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
sys.stdout.write(m.protect_unknown_current_execution(pathlib.Path(sys.argv[1]).read_text()))`;
  const rendered = spawnSync('python3', ['-B', '-c', program, source], { encoding: 'utf8' });
  assert.equal(rendered.status, 0, rendered.stderr);
  const dir = mkdtempSync(join(tmpdir(), 'TEST-reddit-unknown-'));
  const policy = join(dir, 'policy.sh'), artifact = join(dir, 'fixture', 'reader-summary-clean-real-day-collection.2026-12-18.v1.json');
  mkdirSync(join(dir, 'fixture'));
  writeFileSync(policy, rendered.stdout);
  const check = () => spawnSync('bash', ['-c', 'source "$1"; known_execution_states "$2"', '_', policy, artifact]).status;
  try {
    writeFileSync(artifact, JSON.stringify({ scans: [{ providerKey: 'reddit', status: 'failed' }] }));
    assert.equal(check(), 0);
    for (const state of ['unknown', 'completed', null, 4]) {
      writeFileSync(artifact, JSON.stringify({ scans: [{ providerKey: 'reddit', executionState: state }] }));
      assert.notEqual(check(), 0);
    }
    for (const bad of [{}, { scans: 'bad' }, { scans: [null] }]) {
      writeFileSync(artifact, JSON.stringify(bad));
      assert.notEqual(check(), 0);
    }
    const gate = `  if [[ $artifact_mode == current-slot ]]; then
    artifact_path=$(artifact_path "$artifact_name" "$artifact_day") || return 1
    known_execution_states "$artifact_path" || return 1
  fi
`;
    const partialGate = '  if [[ $mode == current-slot ]]; then known_execution_states "$path" || return 1; fi\n';
    assert.equal(rendered.stdout.split(gate).length - 1, 2);
    assert.equal(rendered.stdout.split(partialGate).length - 1, 1);
    writeFileSync(artifact, '{}');
    const cases = [
      ['valid_artifact', 'valid_artifact current-slot 2026-12-18 fixture partial'],
      ['partial_artifact', 'partial_artifact "$2" 2026-12-18 current-slot'],
      ['valid_hn_rss_recovery', 'valid_hn_rss_recovery current-slot 2026-12-18 fixture partial'],
    ];
    for (const [name, command] of cases) {
      const invoke = () => spawnSync('bash', ['-c',
        'source "$1"; jq() { return 0; }; known_execution_states() { return 1; }; ' + command,
        '_', policy, artifact]).status;
      const local = rendered.stdout.replaceAll('/srv/platform/projects/social-monitor/volumes/collection-artifacts/', `${dir}/`);
      writeFileSync(policy, local);
      assert.notEqual(invoke(), 0, `${name} ignored the guard`);
      const start = local.indexOf(`${name}() {`);
      const pattern = name === 'partial_artifact' ? partialGate : gate;
      const position = local.indexOf(pattern, start);
      assert.ok(start >= 0 && position > start);
      writeFileSync(policy, local.slice(0, position) + local.slice(position + pattern.length));
      assert.equal(invoke(), 0, `${name} mutation did not exercise the guard`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('complete sandbox rendering composes Reddit mode with the current-slot guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-reddit-render-'));
  try {
    const program = `import importlib.util, pathlib, sys
p=pathlib.Path('ops/reddit-history-candidate/render-preclaim-candidate.py')
s=importlib.util.spec_from_file_location('candidate',p); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
m.OUTPUT=pathlib.Path(sys.argv[1])/'rendered'; m.main()`;
    const rendered = spawnSync('python3', ['-B', '-c', program, dir], { encoding: 'utf8' });
    assert.equal(rendered.status, 0, rendered.stderr);
    const policy = join(dir, 'rendered', 'social-monitor-posts-provider-policy.sh');
    const candidate = readFileSync(policy, 'utf8');
    assert.match(candidate, /known_execution_states\(\)/);
    assert.match(candidate, /artifact_mode == historical-reddit/);
    const check = spawnSync('bash', ['-c',
      'source "$1"; artifact_path() { printf "/tmp/fixture\\n"; }; reddit_candidate_load_helpers() { :; }; reddit_best_effort_artifact() { return 0; }; valid_artifact historical-reddit 2026-12-19 fixture partial',
      '_', policy]);
    assert.equal(check.status, 0);
    assert.equal(spawnSync('bash', ['-n', policy]).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sandbox helper loader refuses missing, altered, linked or wrongly permissioned files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-reddit-helper-loader-'));
  const sourceDir = 'ops/reddit-history-candidate';
  const helpers = ['partial-artifact.sh', 'terminal-proof.sh', 'native-writer-guard.sh'];
  try {
    const program = `import importlib.util, pathlib, sys
p=pathlib.Path('ops/reddit-history-candidate/render-preclaim-candidate.py')
s=importlib.util.spec_from_file_location('candidate',p); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
sys.stdout.write(m.reddit_helper_loader())`;
    const rendered = spawnSync('python3', ['-B', '-c', program], { encoding: 'utf8' });
    assert.equal(rendered.status, 0, rendered.stderr);
    const helperDir = join(dir, 'helpers'); mkdirSync(helperDir);
    for (const helper of helpers) writeFileSync(join(helperDir, helper), readFileSync(join(sourceDir, helper)));
    const loader = rendered.stdout.replace('/usr/local/lib/social-monitor/reddit-history', helperDir);
    const run = (badMode = false) => spawnSync('bash', ['-c',
      `stat() { if [[ "$2" == '%u:%g:%a' ]]; then printf '0:0:755'; elif [[ "\${BAD_MODE:-}" == 1 ]]; then printf '0:0:666:1'; else printf '0:0:644:1'; fi; }; ${loader}\n` +
      'reddit_candidate_load_helpers && declare -F reddit_best_effort_artifact >/dev/null && declare -F reddit_best_effort_terminal_proof >/dev/null && declare -F reddit_native_writer_verify >/dev/null',
    ], { env: { ...process.env, BAD_MODE: badMode ? '1' : '0' } }).status;
    assert.equal(run(), 0);
    assert.notEqual(run(true), 0);
    const guard = join(helperDir, helpers[2]), guardBytes = readFileSync(guard);
    writeFileSync(guard, Buffer.concat([guardBytes, Buffer.from('\n# altered\n')]));
    assert.notEqual(run(), 0);
    writeFileSync(guard, guardBytes);
    const target = join(helperDir, helpers[0]), original = readFileSync(target);
    writeFileSync(target, Buffer.concat([original, Buffer.from('\n# altered\n')]));
    assert.notEqual(run(), 0);
    unlinkSync(target); symlinkSync(resolve(sourceDir, helpers[0]), target);
    assert.notEqual(run(), 0);
    unlinkSync(target);
    assert.notEqual(run(), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
