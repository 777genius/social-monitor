#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { CORE_SCHEMA, load } = require('js-yaml') as {
  readonly CORE_SCHEMA: object;
  load(source: string, options: { schema: object; json: false }): unknown;
};
const CI_VM_RUNNER = "ubuntu-24.04";
const READY_GATE = "github.event_name != 'pull_request' || github.event.pull_request.draft == false";
const WORKFLOW = '.github/workflows/pull-request.yml';
const FRAGMENT = 'ops/ci/release-candidate-job.yml';
const CHECKOUT = 'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10';
const NODE = 'actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e';
const PYTHON = 'actions/setup-python@ece7cb06caefa5fff74198d8649806c4678c61a1';
const DOCKER = 'docker/setup-docker-action@2bf61fb9464cc67f0cbdeabed6aa0380accd1c70';
const UPLOAD = 'actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f';
const DIRECTORY = '${{ runner.temp }}/api-candidate-${{ github.run_id }}';
const ROOT_ENV = {
  DATABASE_URL: 'postgresql://social_monitor_ci:social_monitor_local_password@127.0.0.1:5432/social_monitor_ci',
};
const GATES = [
  'npm run check:container',
  'npm run check:runtime-compose',
  'npm run check:production-lifecycle-runner:containment', 'npm run check:production-deploy-lifecycle',
  "python3 -m unittest discover -s ops/deploy/posts-only-current -p 'test_*.py'",
];
const HELPER = [
  'set -euo pipefail',
  'node scripts/ci/release-candidate.mjs \\',
  '--directory "$CANDIDATE_DIRECTORY" \\',
  '--source-sha "$GITHUB_SHA" --run-id "$GITHUB_RUN_ID" \\',
  '--controller-dir ops/release/hetzner',
].join('\n');
const FILES = [
  'candidate.tar', 'candidate.tar.sha256', 'manifest.json', 'phases.json',
  'image-id.txt', 'source-sha.txt',
];

const X_HOST_FIXTURE = [
  'set -euo pipefail', 'fixture=/root/social-monitor-x-component-contract-tests',
  'sudo test ! -e "$fixture"',
  'sudo mkdir -p "$fixture/ops/release" "$fixture/ops/deploy/production-runtime"',
  'sudo cp -R ops/release/hetzner "$fixture/ops/release/"',
  'sudo cp ops/deploy/production-runtime/x-launch-guard.py "$fixture/ops/deploy/production-runtime/"',
  'sudo chmod -R go-w "$fixture"',
  'sudo /usr/bin/env -i PATH=/usr/bin:/bin PYTHONDONTWRITEBYTECODE=1 /usr/bin/python3 -B -m unittest discover -v -s "$fixture/ops/release/hetzner" -p \'x_*_test.py\'',
].join('\n');

type Mapping = Record<string, unknown>;
function mapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function onlyKeys(value: Mapping, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
function commands(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).join('\n');
}
function action(step: Mapping | undefined, uses: string, options: Mapping): boolean {
  return step !== undefined && onlyKeys(step, ['name', 'uses', 'with']) &&
    typeof step.name === 'string' && step.name.length > 0 &&
    step.uses === uses && isDeepStrictEqual(step.with, options);
}
function run(step: Mapping | undefined, expected: string, env?: Mapping): boolean {
  return step !== undefined && onlyKeys(step, env === undefined
    ? ['name', 'run'] : ['name', 'run', 'env']) &&
    typeof step.name === 'string' && step.name.length > 0 &&
    commands(step.run) === expected && isDeepStrictEqual(step.env, env);
}

export function candidateWorkflowViolations(workflow: unknown, fragment: unknown): string[] {
  const fail = [`${WORKFLOW}: candidate/lifecycle graph must match ${FRAGMENT}, preserve independent exact-SHA checks and require both successes`];
  const ids = ['production_candidate', 'production_lifecycle', 'production_runtime'];
  if (!mapping(workflow) || !mapping(fragment) || !onlyKeys(fragment, ids) ||
      Object.keys(fragment).length !== ids.length || !mapping(workflow.jobs) ||
      !isDeepStrictEqual(workflow.permissions, { contents: 'read' }) ||
      !isDeepStrictEqual(workflow.env, ROOT_ENV) || workflow.defaults !== undefined) return fail;
  for (const id of ids) {
    const job = workflow.jobs[id];
    const reviewed = fragment[id];
    // Routing is qualified independently; the complete execution plan stays exact.
    const expected = reviewed;
    if (!mapping(job) || !isDeepStrictEqual(job, expected) ||
        !onlyKeys(job, ['name', 'runs-on', 'timeout-minutes', 'permissions', 'steps',
          'if', ...(id === 'production_runtime' ? ['needs'] : [])]) ||
        job.if !== (id === 'production_runtime' ? `always() && !cancelled() && (${READY_GATE})` : READY_GATE) ||
        job['runs-on'] !== CI_VM_RUNNER ||
        job['timeout-minutes'] !== (id === 'production_runtime' ? 5 : 45) ||
        !isDeepStrictEqual(job.permissions, { contents: 'read' }) ||
        !Array.isArray(job.steps) || !job.steps.every(mapping)) return fail;
  }
  const job = workflow.jobs.production_candidate as Mapping;
  const lifecycle = workflow.jobs.production_lifecycle as Mapping;
  const aggregate = workflow.jobs.production_runtime as Mapping;
  const lifecycleSteps = lifecycle.steps as Mapping[];
  const aggregateSteps = aggregate.steps as Mapping[];
  const checkoutOptions = { ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false };
  if (job.name !== 'Production immutable candidate' || (job.steps as Mapping[]).length !== 7 ||
      lifecycle.name !== 'Production deploy lifecycle fixtures' || lifecycleSteps.length !== 10 ||
      !action(lifecycleSteps[0], CHECKOUT, checkoutOptions) ||
      !action(lifecycleSteps[1], NODE, { 'node-version': '24.22.3' }) ||
      !run(lifecycleSteps[2], ['set -euo pipefail', ...GATES].join('\n')) ||
      !action(lifecycleSteps[3], PYTHON, { 'python-version': '3.13' }) ||
      !run(lifecycleSteps[4], ['set -euo pipefail',
        "python -m pip install --disable-pip-version-check -e 'apps/x-collector[dev]'",
        "python -m pytest -m 'not real_e2e' apps/x-collector/tests"].join('\n')) ||
      !action(lifecycleSteps[5], DOCKER, {
        version: 'v29.8.2', 'set-host': true,
        'daemon-config': '{"features":{"containerd-snapshotter":true}}',
      }) ||
      !run(lifecycleSteps[6], ['set -euo pipefail', 'python3 scripts/ci/x-collector-image.test.py',
        'bash scripts/ci/x-collector-image.sh'].join('\n')) ||
      !action(lifecycleSteps[7], UPLOAD, {
        name: 'x-collector-image-${{ github.run_id }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/x-collector-candidate/', 'if-no-files-found': 'error', 'retention-days': 7,
      }) ||
      !run(lifecycleSteps[8], X_HOST_FIXTURE) ||
      !run(lifecycleSteps[9], 'node --experimental-strip-types --test scripts/ci/hetzner-x-release.test.mts') ||
      aggregate.name !== 'Production container and deploy lifecycle' ||
      !isDeepStrictEqual(aggregate.needs, ['production_candidate', 'production_lifecycle']) ||
      aggregateSteps.length !== 1 ||
      !run(aggregateSteps[0], ['set -euo pipefail',
        'test "${{ needs.production_candidate.result }}" = "success"',
        'test "${{ needs.production_lifecycle.result }}" = "success"'].join('\n'))) return fail;
  const steps = job.steps as Mapping[];
  if (!action(steps[0], CHECKOUT, {
    ref: '${{ github.sha }}',
    'fetch-depth': 0, 'persist-credentials': false,
  }) || !action(steps[1], NODE, { 'node-version': '24.22.3' }) ||
      !action(steps[2], DOCKER, {
        version: 'v29.8.2', 'set-host': true,
        'daemon-config': '{"features":{"containerd-snapshotter":true}}',
      }) || !run(steps[3], ['set -euo pipefail',
        'node --test scripts/ci/release-candidate.test.mjs ops/release/e2e/harness.test.mjs',
        'node --experimental-strip-types --test scripts/ci/candidate-runtime.test.mts'].join('\n')) ||
      !run(steps[4], HELPER, {
        CANDIDATE_DIRECTORY: DIRECTORY,
      })) return fail;
  if (!action(steps[5], UPLOAD, {
    name: 'api-candidate-${{ github.sha }}-${{ github.run_id }}',
    path: FILES.map((file) => `${DIRECTORY}/${file}`).join('\n') + '\n',
    'if-no-files-found': 'error', 'retention-days': 1,
  })) return fail;
  const evidence = steps[6];
  if (evidence === undefined || !onlyKeys(evidence, ['name', 'if', 'uses', 'with']) ||
      typeof evidence.name !== 'string' || evidence.name.length === 0 ||
      evidence.if !== 'failure()' || evidence.uses !== UPLOAD ||
      !isDeepStrictEqual(evidence.with, {
        name: 'api-candidate-phases-${{ github.sha }}-${{ github.run_id }}',
        path: `${DIRECTORY}/phases.json`,
        'if-no-files-found': 'ignore', 'retention-days': 1,
      })) return fail;
  // A second producer/upload elsewhere in this run could undermine build-once
  // authority despite the canonical child being correct.
  for (const [id, other] of Object.entries(workflow.jobs)) {
    if (ids.includes(id)) continue;
    if (!mapping(other) || !Array.isArray(other.steps)) return fail;
    for (const step of other.steps) {
      if (!mapping(step)) return fail;
      if ((typeof step.run === 'string' && /release-candidate\.mjs|docker\s+(?:build|save)\b/u.test(step.run)) ||
          (step.uses === UPLOAD && mapping(step.with) &&
            typeof step.with.name === 'string' && step.with.name.startsWith('api-candidate-'))) return fail;
    }
  }
  return [];
}

function parse(source: string): unknown {
  if (Buffer.byteLength(source) === 0 || Buffer.byteLength(source) > 256 * 1024) {
    throw new Error('Nonempty YAML within 256 KiB required');
  }
  return load(source, { schema: CORE_SCHEMA, json: false });
}

export function candidateWorkflowSourceViolations(
  workflowSource: string, fragmentSource: string,
): string[] {
  try {
    return candidateWorkflowViolations(parse(workflowSource), parse(fragmentSource));
  } catch {
    return [`${WORKFLOW} and ${FRAGMENT}: invalid YAML, duplicate mapping key, or invalid bounded document`];
  }
}

export function main(): void {
  let violations: string[];
  try {
    violations = candidateWorkflowSourceViolations(
      readFileSync(WORKFLOW, 'utf8'), readFileSync(FRAGMENT, 'utf8'),
    );
  } catch {
    violations = [`${WORKFLOW} and ${FRAGMENT}: canonical candidate documents could not be read or checked`];
  }
  if (violations.length > 0) {
    process.stderr.write(violations.join('\n') + '\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write('Release candidate workflow contract OK\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
