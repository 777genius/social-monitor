// Each label states the CI regression the mutated workflow must reject.
export const unitMutations = [
  ['security vendor verification removed', (w) => { const s = w.jobs.security_contracts.steps; s.splice(s.findIndex((x) => x.run === 'python3 scripts/rebuild-security-vendors.py'), 1); }],
  ['security vendor verification masked', (w) => { w.jobs.static_quality.steps.find((x) => x.run === 'python3 scripts/rebuild-security-vendors.py')['continue-on-error'] = true; }],
  // Regression: drafts run only the light lane; ready_for_review must still start the heavy jobs.
  ['heavy shards run on draft pull requests', (w) => delete w.jobs.backend_unit_shards.if],
  ['heavy build runs on draft pull requests', (w) => delete w.jobs.backend_build_contracts.if],
  ['aggregate ignores the draft gate', (w) => w.jobs.backend_unit.if = 'always() && !cancelled()'],
  ['ready_for_review does not trigger CI', (w) => w.on.pull_request = null],
  // Regression: optimization flags must not suppress lifecycle scripts or
  // weaken the standalone audit; concurrency stays a shard2-only experiment.
  ['unit install drops offline preference', (w) => replaceRun(w, 'backend_unit_shards', ' --prefer-offline', '')],
  ['unit install drops no-audit scope', (w) => replaceRun(w, 'backend_unit_shards', ' --no-audit', '')],
  ['unit lifecycle scripts disabled', (w) => replaceRun(w, 'backend_unit_shards', 'npm ci --prefer-offline --no-audit', 'npm ci --prefer-offline --no-audit --ignore-scripts')],
  ['unit dev dependencies omitted', (w) => replaceRun(w, 'backend_unit_shards', 'npm ci --prefer-offline --no-audit', 'npm ci --prefer-offline --no-audit --omit=dev')],
  ['Prisma generation omitted', (w) => replaceRun(w, 'backend_unit_shards', 'npm run prisma:generate', 'true')],
  ['no-audit copied into security install', (w) => replaceRun(w, 'security_contracts', 'npm ci', 'npm ci --no-audit')],
  ['standalone dependency audit omitted', (w) => replaceRun(w, 'security_contracts', 'npm run check:dependencies', 'true')],
  ['standalone dependency audit masked', (w) => replaceRun(w, 'security_contracts', 'npm run check:dependencies', 'npm run check:dependencies || true')],
  ['global advisory suppression', (w) => w.env.NPM_CONFIG_AUDIT = 'false'],
  ['all shards use two workers', (w) => replaceRun(w, 'backend_unit_shards', 'unit_workers=(--runInBand)', 'unit_workers=(--maxWorkers=2)')],
  ['pilot expanded beyond shard2', (w) => replaceRun(w, 'backend_unit_shards', '"${{ matrix.shard }}" = 2', '"${{ matrix.shard }}" != 6')],
  ['pilot moved to shard3', (w) => replaceRun(w, 'backend_unit_shards', '"${{ matrix.shard }}" = 2', '"${{ matrix.shard }}" = 3')],
  ['four-worker pilot', (w) => replaceRun(w, 'backend_unit_shards', '--maxWorkers=2', '--maxWorkers=4')],
  ['percentage-worker pilot', (w) => replaceRun(w, 'backend_unit_shards', '--maxWorkers=2', '--maxWorkers=50%')],
  ['unbounded Jest defaults', (w) => replaceRun(w, 'backend_unit_shards', '"${unit_workers[@]}" ', '')],
  ['inventory uses two workers', (w) => replaceRun(w, 'backend_unit_shards', '--runInBand --testPathIgnorePatterns=', '--maxWorkers=2 --testPathIgnorePatterns=')],
  ['worker array appended to override pilot', (w) => replaceRun(w, 'backend_unit_shards', 'unit_workers=(--maxWorkers=2)', 'unit_workers+=(--maxWorkers=2)')],
  ['unit execution duplicated', (w) => { const step = lastRun(w, 'backend_unit_shards'); w.jobs.backend_unit_shards.steps.push({ ...step }); }],
  ['missing shard', (w) => w.jobs.backend_unit_shards.strategy.matrix.shard.pop()],
  ['duplicate shard', (w) => w.jobs.backend_unit_shards.strategy.matrix.shard[3] = 3],
  ['matrix exclusion silently removes shard', (w) => w.jobs.backend_unit_shards.strategy.matrix.exclude = [{ shard: 4 }]],
  ['wrong denominator', (w) => replaceRun(w, 'backend_unit_shards', '/6', '/4')],
  ...['--testPathPattern=small', '--onlyChanged', '--changedSince=main', '-t small', '--passWithNoTests', '--testPathIgnorePatterns=hidden', '--testNamePattern=small'].map((filter) =>
    [`narrowed candidate selector ${filter}`, (w) => lastRun(w, 'backend_unit_shards').run += ` ${filter}`]),
  ['subset inventory', (w) => replaceRun(w, 'backend_unit_shards', '--listTests --json', '--listTests --json --shard=${{ matrix.shard }}/6')],
  ['unit timeout removed', (w) => replaceRun(w, 'backend_unit_shards', 'node scripts/run-with-timeout.mjs --timeout-ms 2700000 --node-options "--max-old-space-size=4096 --experimental-vm-modules" -- ', '')],
  ['bare-unit memory budget restored accidentally', (w) => replaceRun(w, 'backend_unit_shards', '--max-old-space-size=4096', '--max-old-space-size=2048')],
  ['bare-unit execution deadline restored accidentally', (w) => replaceRun(w, 'backend_unit_shards', '--timeout-ms 2700000', '--timeout-ms 900000')],
  ['bare-unit job deadline restored accidentally', (w) => w.jobs.backend_unit_shards['timeout-minutes'] = 45],
  ['unbounded coverage job deadline', (w) => w.jobs.backend_unit_shards['timeout-minutes'] = 61],
  ['coverage removed', (w) => replaceRun(w, 'backend_unit_shards', '--coverage ', '')],
  ['command exit masked', (w) => lastRun(w, 'backend_unit_shards').run += ' || true'],
  ['aggregate only excludes failure', (w) => w.jobs.backend_unit.steps[0].run = w.jobs.backend_unit.steps[0].run.replace('assert_result impact "$IMPACT_RESULT" success', '[[ "$IMPACT_RESULT" != "failure" ]]')],
  ['aggregate command failure masked', (w) => w.jobs.backend_unit.steps[0].run += '\ntrue'],
  ['aggregate command boundaries folded into a successful set builtin', (w) => w.jobs.backend_unit.steps[0].run = w.jobs.backend_unit.steps[0].run.replaceAll('\n', ' ')],
  ['canary command boundaries folded into a successful set builtin', (w) => lastRun(w, 'backend_build_contracts').run = lastRun(w, 'backend_build_contracts').run.replaceAll('\n', ' ')],
  ['aggregate not always', (w) => w.jobs.backend_unit.if = 'success()'],
  ['aggregate survives cancellation', (w) => w.jobs.backend_unit.if = 'always()'],
  ['contract job missing from needs', (w) => w.jobs.backend_unit.needs = w.jobs.backend_unit.needs.filter((id) => id !== 'backend_build_contracts')],
  ['shards missing from needs', (w) => w.jobs.backend_unit.needs = w.jobs.backend_unit.needs.filter((id) => id !== 'backend_unit_shards')],
  ['contract success not checked', (w) => w.jobs.backend_unit.steps[0].run = w.jobs.backend_unit.steps[0].run.split('\n').slice(0, 2).join('\n')],
  ['completeness defaults to historical four reports', (w) => replaceRun(w, 'backend_unit', ' --shards 6', '')],
  ['completeness proof removed', (w) => w.jobs.backend_unit.steps.pop()],
  ['aggregate dependencies installed', (w) => w.jobs.backend_unit.steps.push({ run: 'npm ci' })],
  ['contract moved outside aggregate closure', (w) => {
    const job = w.jobs.backend_build_contracts;
    w.jobs.unrequired_contract = { 'runs-on': 'ubuntu-latest', steps: [job.steps.splice(6, 1)[0]] };
  }],
  ['first canary failure masked by second command', (w) => lastRun(w, 'backend_build_contracts').run = lastRun(w, 'backend_build_contracts').run.replace('set -euo pipefail\n', '')],
  ['duplicate full unit execution', (w) => w.jobs.extra = { steps: [{ run: 'npm test' }] }],
  ['obsolete main SHAs keep competing', (w) => w.concurrency.group = '${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}'],
  ['different PRs share one workflow group', (w) => w.concurrency.group = '${{ github.workflow }}'],
  ['dispatch collides with push-main by ref', (w) => w.concurrency.group = '${{ github.workflow }}-${{ github.ref }}'],
  ['PR updates lose current-PR cancellation', (w) => w.concurrency.group = "${{ github.workflow }}-${{ (github.event_name == 'push' && github.ref) || github.sha }}"],
  ...['merge_group', 'workflow_dispatch'].map((event) => [
    `${event} SHAs collide by ref`, (w) => w.concurrency.group = `\${{ github.workflow }}-\${{ github.event.pull_request.number || ((github.event_name == 'push' || github.event_name == '${event}') && github.ref) || github.sha }}`,
  ]),
  ['obsolete main cancellation disabled', (w) => w.concurrency['cancel-in-progress'] = false],
  ['manual runs use blanket cancellation', (w) => w.concurrency['cancel-in-progress'] = true],
  ['aggregate uses a full VM', (w) => w.jobs.backend_unit['runs-on'] = 'ubuntu-latest'],
  ['aggregate uses an arbitrary runner', (w) => w.jobs.backend_unit['runs-on'] = 'self-hosted'],
  ['aggregate exceeds its ten-minute cap', (w) => w.jobs.backend_unit['timeout-minutes'] = 15],
  ['push-main trigger omitted', (w) => delete w.on.push],
  ['push limited by path filter', (w) => w.on.push.paths = ['libs/**']],
  ['PR write permission', (w) => w.permissions['id-token'] = 'write'],
  ['shard write permission', (w) => w.jobs.backend_unit_shards.permissions = 'write-all'],
  ['inventory upload overwrites shard directory', (w) => w.jobs.backend_unit.steps.find((s) => s.uses?.startsWith('actions/download-artifact@')).with['merge-multiple'] = true],
  ['checkout executes another revision', (w) => w.jobs.backend_unit_shards.steps.find((s) => s.uses?.startsWith('actions/checkout@')).with.ref = 'main'],
  ['hidden Jest environment', (w) => w.jobs.backend_unit_shards.env = { JEST_JOBS: 'changed' }],
  ...['backend_unit_shards', 'backend_unit', 'backend_build_contracts'].flatMap((id) => [
    [`${id} continue-on-error`, (w) => w.jobs[id]['continue-on-error'] = true],
    [`${id} step skip`, (w) => w.jobs[id].steps[0].if = false],
  ]),
];
function lastRun(workflow, id) { return workflow.jobs[id].steps.filter((step) => typeof step.run === 'string').at(-1); }
function replaceRun(workflow, id, before, after) {
  const step = workflow.jobs[id].steps.find((step) => step.run?.includes(before));
  if (!step) throw new Error(`mutation target absent: ${before}`);
  step.run = step.run.replace(before, after);
}

export const coverageMutations = [
  ['draft coverage scope omitted', (w) => delete w.jobs.coverage_scope],
  ['preflight ignores the draft scope', (w) => w.jobs.coverage_artifacts.if = "github.event.workflow_run.conclusion == 'success'"],
  ['metadata preflight omitted', (w) => delete w.jobs.coverage_artifacts],
  ['metadata preflight bypassed', (w) => delete w.jobs.backend_unit_coverage.needs],
  ['failed-run metadata accepted', (w) => delete w.jobs.coverage_artifacts.if],
  ['preflight gets OIDC writer', (w) => w.jobs.coverage_artifacts.permissions['id-token'] = 'write'],
  ['metadata sourced from another run', (w) => w.jobs.coverage_artifacts.steps[0].env.RUN_ID = '${{ github.run_id }}'],
  ['expired metadata accepted', (w) => replaceRun(w, 'coverage_artifacts', '.expired == false', 'true')],
  ['wrong-run metadata accepted', (w) => replaceRun(w, 'coverage_artifacts', '.workflow_run.id == $run_id', 'true')],
  ['all six artifacts downloaded by each shard', (w) => {
    const parameters = w.jobs.backend_unit_coverage.steps[0].with;
    delete parameters.name;
    parameters.pattern = 'backend-unit-coverage-*';
  }],
  ['own-shard validation mismatched', (w) => w.jobs.backend_unit_coverage.steps[1].env.SHARD = 1],
  ['symlink guard removed', (w) => replaceRun(w, 'backend_unit_coverage', 'test ! -L "$directory/lcov.info"', 'true')],
  ['wrong PR attribution', (w) => w.jobs.backend_unit_coverage.steps[2].with.override_pr = '${{ github.event.number }}'],
  ['sixth artifact omitted', (w) => w.jobs.backend_unit_coverage.strategy.matrix.shard.pop()],
  ['extra coverage shard', (w) => w.jobs.backend_unit_coverage.strategy.matrix.shard.push(7)],
  ['artifact completeness omitted', (w) => w.jobs.backend_unit_coverage.steps.splice(1, 1)],
  ['artifact completeness narrowed', (w) => w.jobs.coverage_artifacts.steps[0].run = w.jobs.coverage_artifacts.steps[0].run.replace('backend-unit-coverage-6', 'backend-unit-coverage-5')],
  ['PR event gets OIDC writer', (w) => w.on = { pull_request: null }],
  ['global OIDC writer', (w) => w.permissions['id-token'] = 'write'],
  ['failed CI upload', (w) => delete w.jobs.backend_unit_coverage.if],
  ['untrusted checkout in privileged workflow', (w) => w.jobs.backend_unit_coverage.steps.unshift({ uses: 'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10' })],
  ['untrusted code execution', (w) => w.jobs.backend_unit_coverage.steps.push({ run: 'npm ci && npm test' })],
  ['artifact JSON treated as shell code', (w) => w.jobs.backend_unit_coverage.steps.push({ run: 'eval "$(cat coverage-data/execution.json)"' })],
  ['wrong commit attribution', (w) => w.jobs.backend_unit_coverage.steps[2].with.override_commit = '${{ github.sha }}'],
  ['wrong artifact run', (w) => delete w.jobs.backend_unit_coverage.steps[0].with['run-id']],
  ['artifact name chosen by untrusted output', (w) => w.jobs.backend_unit_coverage.steps[0].with.name = '${{ github.event.workflow_run.name }}'],
  ['Codecov outage gates correctness', (w) => w.jobs.backend_unit_coverage.steps[2].with.fail_ci_if_error = true],
  ['Codecov scans artifact code', (w) => w.jobs.backend_unit_coverage.steps[2].with.disable_search = false],
  ['Codecov runs downloaded command', (w) => w.jobs.backend_unit_coverage.steps[2].with.run_command = 'coverage-data/run.sh'],
  ['unpinned uploader', (w) => w.jobs.backend_unit_coverage.steps[2].uses = 'codecov/codecov-action@main'],
  ['another privileged job', (w) => w.jobs.extra = { permissions: { 'id-token': 'write' } }],
];
