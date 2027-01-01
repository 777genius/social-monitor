import yaml from 'js-yaml';
import { projectScopedBackendWorkflow } from './ci-impact-contract.mjs';

// js-yaml is already reproducibly locked at the root by ESLint's dependency graph.
// Parse the full document with duplicate-key rejection. Commands below use a
// deliberately small shell language: fixed argv, or fail-fast sequential lines.
export const ciVmRunner = "ubuntu-24.04";
export const nativeRunnerEnvironment = Object.freeze({
  CI_NATIVE_RUNNER: ciVmRunner, CI_NATIVE_ENVIRONMENT: '${{ runner.environment }}',
});
const checkout = 'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10';
const node = 'actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e';
const upload = 'actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f';
const download = 'actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131';
const codecov = 'codecov/codecov-action@fb8b3582c8e4def4969c97caa2f19720cb33a72f';
const shard = '${{ matrix.shard }}';
const jest = 'node scripts/run-with-timeout.mjs --timeout-ms 2700000 --node-options "--max-old-space-size=4096 --experimental-vm-modules" -- ./node_modules/.bin/jest --config jest.config.ts';
const ignore = 'unit_ignore="$(node scripts/ci/verify-jest-shard-completeness.mjs --ignore-pattern ops/ci/jest-inventory-exclusions.txt)"';
const selector = '--testPathIgnorePatterns="$unit_ignore"';
const inventory = 'node scripts/run-with-timeout.mjs --timeout-ms 120000 --node-options --max-old-space-size=2048 -- ./node_modules/.bin/jest --config jest.config.ts --runInBand --testPathIgnorePatterns="$unit_ignore" --listTests --json > reports/inventory.json';
const proof = 'node scripts/ci/verify-jest-shard-completeness.mjs --reports unit-reports --root . --exclusions ops/ci/jest-inventory-exclusions.txt --shards 6';
const canary = 'set -euo pipefail\nnode --test scripts/lib/reader-promotion-v2-production-canary-control.test.mjs\nnode scripts/run-with-timeout.mjs --timeout-ms 120000 --node-options --max-old-space-size=1024 -- ./node_modules/.bin/jest --config jest.config.ts --runInBand --runTestsByPath scripts/lib/reader-promotion-v2-production-canary-runner.spec.ts\nbash ops/deploy/production-runtime/reader-promotion-v2-production-canary.test.sh';
const normalize = (value) => typeof value === 'string' ? value.trim().split(/\r?\n/u)
  .map((line) => line.trim().replace(/[ \t]+/gu, ' ')).filter(Boolean).join('\n') : value;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => record(value) && Object.keys(value).every((key) => allowed.includes(key));
const equal = (left, right) => {
  if (record(right)) return record(left) && Object.keys(left).length === Object.keys(right).length &&
    Object.entries(right).every(([key, value]) => equal(left[key], value));
  if (Array.isArray(right)) return Array.isArray(left) && left.length === right.length && left.every((value, i) => equal(value, right[i]));
  return left === right;
};

function parse(source) {
  return yaml.load(source, { schema: yaml.JSON_SCHEMA, json: false });
}

function jobChecks(job, id, expectedName, expectedSteps, errors, extra = [], requiredTimeout = null, expectedRunner = ciVmRunner) {
  const reject = (message) => errors.push(`${id}: ${message}`);
  if (!keys(job, ['name', 'runs-on', 'timeout-minutes', 'steps', ...extra])) {
    reject('unknown execution keys, masking or skip policy');
    return;
  }
  if (job.name !== expectedName || job['runs-on'] !== expectedRunner ||
      !Number.isInteger(job['timeout-minutes']) || job['timeout-minutes'] < 1 ||
      (requiredTimeout === null ? job['timeout-minutes'] > 45 : job['timeout-minutes'] !== requiredTimeout)) {
    reject('stable name, runner and bounded timeout required');
  }
  if (!Array.isArray(job.steps) || job.steps.length !== expectedSteps.length) {
    reject('complete execution steps required exactly once');
    return;
  }
  job.steps.forEach((step, index) => {
    const expected = expectedSteps[index];
    if (!keys(step, ['name', ...(expected.id ? ['id'] : []), ...(expected.run ? ['run'] : ['uses', 'with']), ...(expected.env ? ['env'] : [])]) ||
        step.id !== expected.id) {
      reject(`step ${index + 1}: conditional, masking or unknown step key`);
    } else if (!equal(step.env, expected.env)) {
      reject(`step ${index + 1}: scoped trusted workflow inputs required`);
    } else if (expected.run) {
      if (normalize(step.run) !== normalize(expected.run)) reject(`step ${index + 1}: unfiltered, bounded fail-fast command required`);
    } else if (step.uses !== expected.uses || !equal(step.with, expected.with)) {
      reject(`step ${index + 1}: pinned action and safe data parameters required`);
    }
  });
}
const checkoutStep = (full = false) => ({ uses: checkout, with: {
  ref: '${{ github.sha }}', 'persist-credentials': false, ...(full ? { 'fetch-depth': 0 } : {}),
} });
const nodeStep = (cache = true) => ({ uses: node, with: { 'node-version': '24.22.3', ...(cache ? { cache: 'npm' } : {}) } });
const setup = (full = false) => [checkoutStep(full), nodeStep(), { run: 'npm ci' }, { run: 'npm run prisma:generate' }];
// Exact authenticated, nonroot, runner-only prerequisite; no shard-specific admission.
const nativePg18 = [
  "set -euo pipefail",
  "# Package installation is authorized only on the selected disposable CI VM.",
  "test \"${GITHUB_ACTIONS:-}\" = true",
  "test \"${RUNNER_ENVIRONMENT:-}\" = \"$CI_NATIVE_ENVIRONMENT\"",
  "case \"$CI_NATIVE_RUNNER:$CI_NATIVE_ENVIRONMENT\" in",
  "  ubuntu-24.04:github-hosted) ;;",
  "  *) printf 'Unsupported native CI runner\\n' >&2; exit 1 ;;",
  "esac",
  "test \"${RUNNER_OS:-}\" = Linux",
  "test \"$(id -u)\" -ne 0",
  ". /etc/os-release",
  "test \"$ID\" = ubuntu",
  "test \"$VERSION_ID\" = 24.04",
  "[[ \"$VERSION_CODENAME\" =~ ^[a-z]+$ ]]",
  "pgdg_scratch=\"$(mktemp -d \"$RUNNER_TEMP/firstpub-pgdg-XXXXXXXX\")\"",
  "trap 'rm -rf -- \"$pgdg_scratch\"' EXIT",
  "mkdir -m 700 \"$pgdg_scratch/gnupg\"",
  "curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 60 https://www.postgresql.org/media/keys/ACCC4CF8.asc -o \"$pgdg_scratch/pgdg.asc\"",
  "pgdg_fingerprint=\"$(gpg --batch --homedir \"$pgdg_scratch/gnupg\" --show-keys --with-colons \"$pgdg_scratch/pgdg.asc\" | awk -F: '$1 == \"fpr\" { print $10; exit }')\"",
  "test \"$pgdg_fingerprint\" = B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8",
  "sudo install -m 644 \"$pgdg_scratch/pgdg.asc\" /usr/share/keyrings/firstpub-pgdg.asc",
  "printf 'deb [signed-by=/usr/share/keyrings/firstpub-pgdg.asc] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\\n' \"$VERSION_CODENAME\" | sudo tee /etc/apt/sources.list.d/firstpub-pgdg.list > /dev/null",
  "# Refresh both required signed repositories without unrelated third-party indexes.",
  "test -f /etc/apt/sources.list.d/ubuntu.sources && test ! -L /etc/apt/sources.list.d/ubuntu.sources",
  "test \"$(stat -c '%u:%g:%a:%h' /etc/apt/sources.list.d/ubuntu.sources)\" = 0:0:644:1",
  "awk '/^Signed-By:/ { if ($0 != \"Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\") exit 1; found=1 } END { if (!found) exit 1 }' /etc/apt/sources.list.d/ubuntu.sources",
  "mkdir -m 700 \"$pgdg_scratch/sources\"",
  "cp /etc/apt/sources.list.d/ubuntu.sources \"$pgdg_scratch/sources/ubuntu.sources\"",
  "cp /etc/apt/sources.list.d/firstpub-pgdg.list \"$pgdg_scratch/sources/firstpub-pgdg.list\"",
  "sudo timeout 180 apt-get -o Dir::Etc::sourcelist=- -o Dir::Etc::sourceparts=\"$pgdg_scratch/sources\" -o APT::Update::Error-Mode=any -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 -o Acquire::Retries=2 update",
  "sudo env DEBIAN_FRONTEND=noninteractive timeout 300 apt-get -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 -o Acquire::Retries=2 install --yes --no-install-recommends postgresql-common",
  "# Install executables only: do not create or start a package-managed cluster.",
  "printf 'create_main_cluster = false\\n' | sudo tee /etc/postgresql-common/createcluster.conf > /dev/null",
  "sudo env DEBIAN_FRONTEND=noninteractive timeout 300 apt-get -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 -o Acquire::Retries=2 install --yes --no-install-recommends postgresql-18 postgresql-client-18 python3-psycopg2",
  "for pg18_tool in initdb pg_ctl postgres psql; do",
  "  pg18_executable=\"/usr/lib/postgresql/18/bin/$pg18_tool\"",
  "  test -x \"$pg18_executable\"",
  "  pg18_version=\"$(\"$pg18_executable\" --version)\"",
  "  [[ \"$pg18_version\" =~ ^$pg18_tool\\ \\(PostgreSQL\\)\\ 18\\. ]]",
  "  printf '%s\\n' \"$pg18_version\"",
  "done",
  "# One shard runs the source-isolation race on its own disposable cluster.",
  `if [ "${shard}" = 1 ]; then`,
  "  SOURCE_CONTAINMENT_CGROUP_TEST=1 npm run check:provider-isolation-ledger",
  "  SOURCE_FENCE_FULL_SCHEMA=1 SOURCE_FENCE_PRISMA_NODE=\"$(command -v node)\" PATH=\"/usr/lib/postgresql/18/bin:$PATH\" timeout 600 /usr/bin/python3 -B -m unittest discover -s ops/deploy/provider-isolation -p 'test_postgres_fence_prototype.py'",
  "  PATH=\"/usr/lib/postgresql/18/bin:$PATH\" timeout 600 python3 -B ops/deploy/provider-isolation/run-source-isolation-e2e.py",
  "fi",
].join('\n');
const coverageMetadataProof = [
  "set -euo pipefail",
  "gh api --paginate --slurp \"/repos/$GH_REPO/actions/runs/$RUN_ID/artifacts?per_page=100\" > artifact-pages.json",
  "jq -e --argjson run_id \"$RUN_ID\" --arg head_sha \"$HEAD_SHA\" '",
  "  def positive_integer: type == \"number\" and . > 0 and floor == .;",
  "  type == \"array\" and length > 0 and",
  "  all(.[]; (.artifacts | type == \"array\") and",
  "    (.total_count | type == \"number\" and . >= 0 and floor == .)) and",
  "  ([.[].artifacts[]] as $all |",
  "    all(.[]; .total_count == ($all | length)) and",
  "    all($all[]; type == \"object\" and (.name | type == \"string\")) and",
  "    ([$all[] | select(.name | startswith(\"backend-unit-coverage-\"))] as $coverage |",
  "      ($coverage | map(.name) | sort) ==",
  "        [\"backend-unit-coverage-1\", \"backend-unit-coverage-2\", \"backend-unit-coverage-3\",",
  "         \"backend-unit-coverage-4\", \"backend-unit-coverage-5\", \"backend-unit-coverage-6\"] and",
  "      ($coverage | map(.id) | unique | length) == 6 and",
  "      all($coverage[];",
  "        (.id | positive_integer) and (.size_in_bytes | positive_integer) and",
  "        .expired == false and (.expires_at | fromdateiso8601) > now and",
  "        .workflow_run.id == $run_id and .workflow_run.head_sha == $head_sha)))",
  "' artifact-pages.json",
].join('\n');
const coverageScopeProof = "set -euo pipefail\n# Light PRs keep six successful required check names, but execute no\n# unit tests. A green job alone is never coverage evidence.\ngh api --paginate --slurp \"/repos/$GH_REPO/actions/runs/$RUN_ID/jobs?per_page=100\" > jobs-pages.json\nready=\"$(jq -er '\n  if type != \"array\" or length == 0 then\n    error(\"missing job inventory\")\n  else\n    ([.[].jobs[] | select(.name | startswith(\"Backend unit shard \"))] as $shards |\n      if ($shards | length) == 1 and $shards[0].conclusion == \"skipped\" then\n        \"false\"\n      elif ($shards | length) == 6 and\n           ([$shards[].name] | unique | length) == 6 and\n           all($shards[]; .conclusion == \"success\") then\n        ([$shards[] | [.steps[]? |\n          select(.name == \"Run backend unit tests once with coverage\") | .conclusion]] as $runs |\n          if all($runs[]; . == [\"success\"]) then \"true\"\n          elif all($runs[]; . == [\"skipped\"]) then \"false\"\n          else error(\"mixed or missing shard execution evidence\") end)\n      else\n        error(\"incomplete or inconsistent unit shard inventory\")\n      end)\n  end\n' jobs-pages.json)\"\ncase \"$ready\" in true|false) ;; *) exit 1 ;; esac\necho \"ready=$ready\" >> \"$GITHUB_OUTPUT\"";
const coverageProof = [
  'set -euo pipefail',
  'shopt -s nullglob dotglob',
  'test -d coverage-data',
  'test ! -L coverage-data',
  'artifacts=(coverage-data/*)',
  'test "${#artifacts[@]}" -eq 1',
  'directory="coverage-data/backend-unit-coverage-$SHARD"',
  'test -d "$directory"',
  'test ! -L "$directory"',
  'files=("$directory"/*)',
  'test "${#files[@]}" -eq 1',
  'test -f "$directory/lcov.info"',
  'test ! -L "$directory/lcov.info"',
  'test -s "$directory/lcov.info"',
].join('\n');
const matrix = { 'fail-fast': false, matrix: { shard: [1, 2, 3, 4, 5, 6] } };
// Draft pull requests run only the light lane; heavy jobs wait for ready_for_review.
export const readyGate = "github.event_name != 'pull_request' || github.event.pull_request.draft == false";
export const prTypes = ['opened', 'synchronize', 'reopened', 'ready_for_review'];

export function backendUnitShardingViolations(source) {
  let workflow;
  try { workflow = parse(source); } catch (error) { return [`pull-request.yml: invalid YAML: ${error.message}`]; }
  const scoped = record(workflow) ? projectScopedBackendWorkflow(workflow) : null;
  const errors = scoped ? [...scoped.errors] : [];
  if (!record(workflow)) return ['pull-request.yml: workflow must be a mapping'];
  if (workflow.name !== 'Pull request checks' || !equal(workflow.on, {
    push: { branches: ['main'] }, pull_request: { types: prTypes }, merge_group: null, workflow_dispatch: null,
  })) errors.push('pull-request.yml: full push-main, PR, merge-group and dispatch triggers required');
  if (!equal(workflow.concurrency, {
    group: "pull-request-checks-${{ github.event_name }}-${{ (github.event_name == 'pull_request' || github.event_name == 'push' || github.event_name == 'merge_group') && (github.event.pull_request.number || github.ref) || github.run_id }}",
    'cancel-in-progress': "${{ github.event_name == 'pull_request' || github.event_name == 'push' || github.event_name == 'merge_group' }}",
  })) errors.push('pull-request.yml: newer code checks must cancel obsolete CI while event groups and each manual run stay isolated');
  if (!equal(workflow.permissions, { contents: 'read' }) || workflow.defaults !== undefined ||
      !equal(Object.keys(workflow.env ?? {}), ['DATABASE_URL'])) errors.push('pull-request.yml: read-only authority and no hidden execution defaults');
  for (const job of Object.values(workflow.jobs ?? {})) {
    if (job?.permissions !== undefined && (!record(job.permissions) || Object.values(job.permissions).some((value) => !['read', 'none'].includes(value)))) {
      errors.push('pull-request.yml: jobs must not grant write authority');
    }
  }
  const jobs = scoped.projected.jobs ?? {};
  jobChecks(jobs.security_contracts, 'security_contracts', 'Security and public contracts', [
    { uses: checkout }, nodeStep(), { run: 'npm ci' }, { run: 'npm run prisma:generate' },
    { run: ['set -euo pipefail', 'npm run check:secrets', 'npm audit --audit-level=moderate', ...[
      'dependencies', 'dependency-compatibility', 'runtime-profile-guards', 'auth-boundary', 'user-auth-boundary',
      'read-api-key-scope', 'write-api-key-scope', 'security-final-sweep', 'backend-ops-readiness',
      'api-health', 'openapi', 'mobile-client-contract', 'events', 'migrations', 'tenant-db-guards',
    ].map((gate) => `npm run check:${gate}`)].join('\n') },
  ], errors, [], 45);
  jobChecks(jobs.backend_unit_shards, 'backend_unit_shards', `Backend unit shard ${shard}/6`, [
    ...setup().map((step) => step.run === 'npm ci' ? { run: 'npm ci --prefer-offline --no-audit' } : step),
    { run: nativePg18, env: nativeRunnerEnvironment },
    { run: 'python3 scripts/run-source-independence-postgres.py',
      env: { SOURCE_INDEPENDENCE_PG_BIN: '/usr/lib/postgresql/18/bin' } },
    { run: `set -euo pipefail\nmkdir -p reports\n${ignore}\n${inventory}` },
    { run: `set -euo pipefail\n${ignore}\n# Provisional shard2 pilot; keep all other executions serial.\nunit_workers=(--runInBand)\nif [ "${shard}" = 2 ]; then\n  unit_workers=(--maxWorkers=2)\nfi\n${jest} "\${unit_workers[@]}" --shard=${shard}/6 ${selector} --coverage --coverageDirectory=coverage --coverageReporters=lcovonly --json --outputFile=reports/execution.json`, env: { TS_NODE_BASEURL: '.' } },
    { uses: upload, with: { name: `backend-unit-report-${shard}`, path: 'reports/*.json', 'if-no-files-found': 'error', 'retention-days': 1 } },
    { uses: upload, with: { name: `backend-unit-coverage-${shard}`, path: 'coverage/lcov.info', 'if-no-files-found': 'error', 'retention-days': 1 } },
  ], errors, ['strategy', 'if'], 60);
  if (jobs.backend_unit_shards?.if !== readyGate) errors.push('backend_unit_shards: heavy shards must be skipped for draft pull requests');
  if (!equal(jobs.backend_unit_shards?.strategy, matrix)) errors.push('backend_unit_shards: all six shards with one consistent denominator required');
  jobChecks(jobs.backend_build_contracts, 'backend_build_contracts', 'Backend build and sandbox contracts', [
    ...setup(true),
    { run: 'npm run check:reader-paired-experiment' }, { run: 'npm run build' },
    { run: 'npm run check:subscription-runtime-auth-pool-e2e' },
    { run: 'npm run check:subscription-runtime-usage-contract' }, { run: canary },
  ], errors, ['if']);
  if (jobs.backend_build_contracts?.if !== readyGate) errors.push('backend_build_contracts: heavy build must be skipped for draft pull requests');
  // The manifest assigns the selected canary Jest contract to this build job;
  // it is excluded from both unit discovery and execution, and runs once.
  const needs = ['backend_unit_shards', 'backend_build_contracts'];
  const aggregate = jobs.backend_unit;
  if (!equal(aggregate?.needs, needs) || aggregate?.if !== `always() && !cancelled() && (${readyGate})`) {
    errors.push('backend_unit: failure aggregate must depend on every backend command and stop after cancellation');
  }
  jobChecks(aggregate, 'backend_unit', 'Backend build and unit tests', [
    { run: `set -euo pipefail\n${needs.map((id) => `test "\${{ needs.${id}.result }}" = "success"`).join('\n')}` },
    checkoutStep(), nodeStep(false),
    { uses: download, with: { pattern: 'backend-unit-report-*', path: 'unit-reports', 'merge-multiple': false } },
    { run: proof },
  ], errors, ['needs', 'if'], 10, ciVmRunner);
  for (const [id, job] of Object.entries(jobs)) {
    if (!['backend_unit', 'production_runtime'].includes(id) && [job?.['runs-on']].flat().includes('ubuntu-slim')) {
      errors.push(`${id}: only the lightweight backend_unit and production_runtime aggregates may use ubuntu-slim`);
    }
    if (id === 'backend_unit_shards') continue;
    for (const step of job?.steps ?? []) {
      if (typeof step.run === 'string' && /\bnpm ci\b/u.test(step.run) && step.run !== 'npm ci') {
        errors.push(`${id}: unit installation flags must stay local to the six-shard job`);
      }
    }
    for (const step of job?.steps ?? []) {
      if (typeof step.run === 'string' && (/(?:^|\s)npm\s+(?:run\s+)?test(?:\s|$)/u.test(step.run) ||
          (/jest\b/u.test(step.run) && /--config[= ]jest.config.ts/u.test(step.run) && !/--runTestsByPath\b/u.test(step.run)))) {
        errors.push(`${id}: full unit execution must occur only in required shards`);
      }
    }
  }
  return errors;
}

export function coverageWorkflowViolations(source) {
  let workflow;
  try { workflow = parse(source); } catch (error) { return [`coverage.yml: invalid YAML: ${error.message}`]; }
  const errors = [];
  if (!keys(workflow, ['name', 'on', 'permissions', 'concurrency', 'jobs']) ||
      workflow.name !== 'Code coverage' || !equal(workflow.on, {
        workflow_run: { workflows: ['Pull request checks'], types: ['completed'] },
      }) || !equal(workflow.permissions, {}) || !equal(workflow.concurrency, {
        group: '${{ github.workflow }}-${{ github.event.workflow_run.id }}', 'cancel-in-progress': false,
      }) || !equal(Object.keys(workflow.jobs ?? {}), ['coverage_scope', 'coverage_artifacts', 'backend_unit_coverage'])) {
    errors.push('coverage.yml: workflow_run data-only uploader with no global write authority required');
  }
  const scope = workflow?.jobs?.coverage_scope;
  if (scope?.if !== "github.event.workflow_run.conclusion == 'success'" ||
      !equal(scope?.permissions, { actions: 'read' }) ||
      !equal(scope?.outputs, { ready: '${{ steps.scope.outputs.ready }}' })) errors.push('coverage.yml: read-only skipped-shard scope gate required');
  jobChecks(scope, 'coverage_scope', 'Coverage scope', [
    { id: 'scope', run: coverageScopeProof, env: { GH_TOKEN: '${{ github.token }}', GH_REPO: '${{ github.repository }}',
      RUN_ID: '${{ github.event.workflow_run.id }}' } },
  ], errors, ['if', 'permissions', 'outputs'], 5, 'ubuntu-slim');
  const preflight = workflow?.jobs?.coverage_artifacts;
  if (preflight?.if !== "github.event.workflow_run.conclusion == 'success' && needs.coverage_scope.outputs.ready == 'true'" ||
      preflight?.needs !== 'coverage_scope' ||
      !equal(preflight?.permissions, { actions: 'read' })) errors.push('coverage.yml: success-only read-only metadata preflight required');
  jobChecks(preflight, 'coverage_artifacts', 'Coverage artifact completeness', [
    { run: coverageMetadataProof, env: { GH_TOKEN: '${{ github.token }}', GH_REPO: '${{ github.repository }}',
      RUN_ID: '${{ github.event.workflow_run.id }}', HEAD_SHA: '${{ github.event.workflow_run.head_sha }}' } },
  ], errors, ['if', 'needs', 'permissions'], 5, 'ubuntu-slim');
  const job = workflow?.jobs?.backend_unit_coverage;
  if (job?.if !== "github.event.workflow_run.conclusion == 'success'" ||
      !equal(job?.permissions, { actions: 'read', contents: 'read', 'id-token': 'write' }) ||
      job?.needs !== 'coverage_artifacts' || !equal(job?.strategy, matrix)) errors.push('coverage.yml: success-only OIDC upload scoped to one job required');
  jobChecks(job, 'backend_unit_coverage', `Backend coverage shard ${shard}/6`, [
    { uses: download, with: { name: `backend-unit-coverage-${shard}`, path: `coverage-data/backend-unit-coverage-${shard}`,
      'github-token': '${{ github.token }}', 'run-id': '${{ github.event.workflow_run.id }}' } },
    { run: coverageProof, env: { SHARD: shard } },
    { uses: codecov, with: { use_oidc: true, fail_ci_if_error: false, disable_search: true,
      files: `coverage-data/backend-unit-coverage-${shard}/lcov.info`, override_commit: '${{ github.event.workflow_run.head_sha }}',
      override_pr: '${{ github.event.workflow_run.pull_requests[0].number }}',
      flags: 'backend-unit', name: `backend-unit-shard-${shard}` } },
  ], errors, ['if', 'permissions', 'strategy', 'needs'], 10, 'ubuntu-latest');
  return errors;
}
