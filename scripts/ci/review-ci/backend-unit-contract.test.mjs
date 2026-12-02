import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { backendUnitShardingViolations, coverageWorkflowViolations } from './backend-unit-contract.mjs';
import { unitMutations, coverageMutations } from './fixtures/workflow-mutations.mjs';

const unit = readFileSync('.github/workflows/pull-request.yml', 'utf8');
const coverage = readFileSync('.github/workflows/coverage.yml', 'utf8');
// Heavy work needs a full VM; only the two reviewed aggregates may use slim.
const currentJobs = yaml.load(unit, { schema: yaml.JSON_SCHEMA }).jobs;
for (const id of Object.keys(currentJobs).filter((id) => !['backend_unit', 'production_runtime'].includes(id))) {
  test(`unit: rejects slim runner for ${id}`, () => {
    const workflow = yaml.load(unit, { schema: yaml.JSON_SCHEMA });
    workflow.jobs[id]['runs-on'] = 'ubuntu-slim';
    assert.ok(backendUnitShardingViolations(yaml.dump(workflow))
      .includes(`${id}: only the lightweight backend_unit and production_runtime aggregates may use ubuntu-slim`));
  });
}
for (const [label, source, check, mutations] of [
  ['unit', unit, backendUnitShardingViolations, unitMutations],
  ['coverage', coverage, coverageWorkflowViolations, coverageMutations],
]) {
  // Regression: textual equality would reject equivalent YAML formatting/key
  // ordering. The semantic contract must accept equivalent execution plans.
  test(`${label}: accepts current and equivalent YAML serialization`, () => {
    assert.deepEqual(check(source), []);
    const parsed = yaml.load(source, { schema: yaml.JSON_SCHEMA });
    const reordered = Object.fromEntries(Object.entries(parsed).reverse());
    assert.deepEqual(check(yaml.dump(reordered, { flowLevel: 5 })), []);
  });
  for (const [regression, mutate] of mutations) {
    // Regression is stated by the mutation label; accepting it would weaken a
    // specific observable completeness, failure propagation or authority gate.
    test(`${label}: rejects ${regression}`, () => {
      const value = yaml.load(source, { schema: yaml.JSON_SCHEMA });
      mutate(value);
      assert.notDeepEqual(check(yaml.dump(value)), []);
    });
  }
  // Regression: malformed YAML must never be reduced to matching source snippets.
  test(`${label}: rejects malformed and duplicate-key YAML`, () => {
    assert.match(check('jobs: [')[0], /invalid YAML/u);
    assert.match(check(`${source}\nname: duplicate\n`)[0], /invalid YAML/u);
  });
}

// These mutations exercise the execution plan: admission must fail before Jest,
// even when inventory reshuffling moves the genuine native cases to another shard.
const prerequisites = (w) => w.jobs.backend_unit_shards.steps.find((step) => step.run?.includes('firstpub-pgdg-'));
for (const [regression, mutate] of [
  ['missing native prerequisite', (w) => w.jobs.backend_unit_shards.steps.splice(w.jobs.backend_unit_shards.steps.indexOf(prerequisites(w)), 1)],
  ['native prerequisite after unit execution', (w) => {
    const steps = w.jobs.backend_unit_shards.steps;
    steps.push(steps.splice(steps.indexOf(prerequisites(w)), 1)[0]);
  }],
  ['assumed native shard number', (w) => prerequisites(w).if = 'matrix.shard == 4'],
  ['native installation failure masked', (w) => prerequisites(w)['continue-on-error'] = true],
  ['native shell failure masked', (w) => prerequisites(w).run += '\ntrue'],
  ...[
    ['shared-host installation', 'test "${RUNNER_ENVIRONMENT:-}" = "$CI_NATIVE_ENVIRONMENT"'],
    ['root native execution', 'test "$(id -u)" -ne 0'],
    ['unauthenticated package signing key', 'test "$pgdg_fingerprint" = B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8'],
    ['automatic package-managed cluster creation', "printf 'create_main_cluster = false\\n'"],
    ['missing genuine PG18 installation', 'postgresql-18 postgresql-client-18'],
    ['missing psql verification', 'initdb pg_ctl postgres psql'],
    ['missing PG18 major verification', '[[ "$pg18_version" =~'],
  ].map(([label, fragment]) => [label, (w) => {
    const step = prerequisites(w);
    assert.ok(step.run.includes(fragment), `missing mutation target: ${fragment}`);
    step.run = step.run.split('\n').filter((line) => !line.includes(fragment)).join('\n');
  }]),
  ...[
    ['unrelated APT repository update', '-o Dir::Etc::sourcelist=- -o Dir::Etc::sourceparts="$pgdg_scratch/sources" '],
    ['missing Ubuntu dependency indexes', 'cp /etc/apt/sources.list.d/ubuntu.sources "$pgdg_scratch/sources/ubuntu.sources"'],
    ['missing signed PGDG index source', 'cp /etc/apt/sources.list.d/firstpub-pgdg.list "$pgdg_scratch/sources/firstpub-pgdg.list"'],
    ['untrusted Ubuntu source custody', "test \"$(stat -c '%u:%g:%a:%h' /etc/apt/sources.list.d/ubuntu.sources)\" = 0:0:644:1"],
    ['unverified Ubuntu signing key', "awk '/^Signed-By:/ { if ($0 != \"Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\") exit 1; found=1 } END { if (!found) exit 1 }' /etc/apt/sources.list.d/ubuntu.sources"],
    ['ignored PGDG index acquisition failure', '-o APT::Update::Error-Mode=any '],
    ['unbounded HTTP acquisition', '-o Acquire::http::Timeout=15 '],
    ['unbounded HTTPS acquisition', '-o Acquire::https::Timeout=15 '],
    ['missing bounded acquisition retries', '-o Acquire::Retries=2 '],
  ].map(([label, fragment]) => [label, (w) => {
    assert.ok(prerequisites(w).run.includes(fragment));
    prerequisites(w).run = prerequisites(w).run.replaceAll(fragment, '');
  }]),
  ['APT signature bypass', (w) => prerequisites(w).run = prerequisites(w).run.replace('[signed-by=', '[trusted=yes signed-by=')],
  ['unbounded package install', (w) => prerequisites(w).run = prerequisites(w).run.replaceAll('timeout 300 ', '')],
  ['native verification executed as root', (w) => prerequisites(w).run = prerequisites(w).run.replace('$("$pg18_executable" --version)', '$(sudo "$pg18_executable" --version)')],
]) {
  test(`unit: rejects ${regression}`, () => {
    const workflow = yaml.load(unit, { schema: yaml.JSON_SCHEMA });
    mutate(workflow);
    assert.notDeepEqual(backendUnitShardingViolations(yaml.dump(workflow)), []);
  });
}

// Execute the actual metadata and per-shard guards using credential-free fixtures.
// Explicit stripping keeps the npm gate compatible with the Node 22.6 floor;
// the CI TypeScript project independently typechecks this test's contracts.
test('coverage metadata and downloaded-file behavior', () => {
  execFileSync(process.execPath, ['--experimental-strip-types', '--test',
    'scripts/ci/review-ci/coverage-data.test.mts'], {
    timeout: 15000, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
});

// Execute the actual inventory and runtime shell with synthetic node argv capture.
// This proves Bash array expansion and one execution per shard without running Jest.
test('unit worker argv is bounded to shard2 and inventory is always serial', () => {
  const steps = currentJobs.backend_unit_shards.steps;
  const inventory = steps.find((step) => step.name === 'List the complete unit inventory before sharding').run;
  const runtime = steps.find((step) => step.name === 'Run backend unit tests once with coverage').run;
  const capture = `node() {
    if [ "$1" = scripts/ci/verify-jest-shard-completeness.mjs ]; then
      printf '%s' '/synthetic-excluded/'
    else
      printf '%s\\0' "$@" >> "$ARGV_FILE"
    fi
  }\n`;
  const directory = mkdtempSync(join(tmpdir(), 'unit-workers-'));
  try {
    for (let shard = 1; shard <= 6; shard += 1) {
      for (const [kind, shell] of [['inventory', inventory], ['runtime', runtime]]) {
        const argvFile = join(directory, `${kind}-${shard}`);
        execFileSync('bash', ['-c', capture + shell.replaceAll('${{ matrix.shard }}', String(shard))], {
          cwd: directory, timeout: 5000, env: { ...process.env, ARGV_FILE: argvFile },
        });
        const args = readFileSync(argvFile, 'utf8').split('\0').slice(0, -1);
        assert.deepEqual(args, [
          'scripts/run-with-timeout.mjs', '--timeout-ms', kind === 'inventory' ? '120000' : '2700000',
          '--node-options', kind === 'inventory' ? '--max-old-space-size=2048' : '--max-old-space-size=4096 --experimental-vm-modules',
          '--', './node_modules/.bin/jest', '--config', 'jest.config.ts',
          kind === 'runtime' && shard === 2 ? '--maxWorkers=2' : '--runInBand',
          ...(kind === 'runtime' ? [`--shard=${shard}/6`] : []),
          '--testPathIgnorePatterns=/synthetic-excluded/',
          ...(kind === 'inventory' ? ['--listTests', '--json'] : [
            '--coverage', '--coverageDirectory=coverage', '--coverageReporters=lcovonly',
            '--json', '--outputFile=reports/execution.json',
          ]),
        ]);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('local Node16 Jest launch preserves VM imports and nested ts-node alias resolution', () => {
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
  for (const name of ['test', 'check:postgres-runtime-pool-unit']) {
    assert.match(scripts[name],
      /--node-options "--max-old-space-size=\d+ --experimental-vm-modules" --env TS_NODE_BASEURL=\. -- jest\b/u);
  }
});

test('E2E Jest launch preserves native ESM and the existing test selection', () => {
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
  assert.equal(scripts['test:e2e'],
    'node scripts/run-with-timeout.mjs --timeout-ms 1200000 --node-options "--max-old-space-size=3072 --experimental-vm-modules" -- jest --config test/jest-e2e.config.ts --maxWorkers=1');
  assert.equal(scripts['check:reader-surface-tenant-isolation'],
    'node scripts/run-with-timeout.mjs --timeout-ms 150000 --clean-env --env READER_SUMMARY_MODEL_PROVIDER=deterministic --env READER_SUMMARY_TOPIC_LABELER=deterministic --node-options "--max-old-space-size=2048 --experimental-vm-modules" -- jest --config test/jest-e2e.config.ts --runInBand --runTestsByPath test/e2e/reader-surfaces.tenant-scope.e2e-spec.ts');
  assert.equal(scripts['check:production-auth-matrix'],
    'node scripts/check-production-auth-matrix.mjs && node scripts/run-with-timeout.mjs --timeout-ms 90000 --clean-env --node-options "--max-old-space-size=1024 --experimental-vm-modules" -- jest --config test/jest-e2e.config.ts --runInBand --runTestsByPath test/e2e/production-auth-boundary-matrix.e2e-spec.ts');
  const authRunner = readFileSync('scripts/check-user-auth-boundary.mjs', 'utf8');
  assert.match(authRunner, /'--clean-env',\s*'--node-options',\s*'--max-old-space-size=1536 --experimental-vm-modules',\s*'--',\s*jestPath,\s*'--config',\s*'test\/jest-e2e\.config\.ts'/u);
  const config = readFileSync('test/jest-e2e.config.ts', 'utf8');
  assert.match(config, /transformIgnorePatterns: \['\/node_modules\/'\]/u);
  assert.match(config, /workerIdleMemoryLimit: '1GiB'/u);
});

test('native compiler workflow verifies security forks before npm ci without bypasses', () => {
  const source = readFileSync('.github/workflows/typescript7-configuration.yml', 'utf8');
  const good = yaml.load(source, { schema: yaml.JSON_SCHEMA });
  const check = (workflow) => {
    const jobs = Object.values(workflow.jobs ?? {});
    const installs = jobs.flatMap((job) => job.steps ?? []).filter((step) =>
      typeof step.run === 'string' && /\bnpm ci\b/u.test(step.run));
    return installs.length === 1 && installs[0].run === 'npm ci --ignore-scripts --no-audit --no-fund' &&
      jobs.every((job) => (job.steps ?? []).every((step, i, steps) => {
      if (typeof step.run !== 'string' || !/\bnpm ci\b/u.test(step.run)) return true;
      const previous = steps[i - 1];
      return previous?.run === 'python3 scripts/rebuild-security-vendors.py' &&
        previous.if === undefined && previous['continue-on-error'] === undefined &&
        Object.keys(previous).every((key) => ['name', 'run'].includes(key));
    }));
  };
  assert.ok(check(good));
  const steps = Object.values(good.jobs).find((job) => job.steps?.some((step) => /\bnpm ci\b/u.test(step.run ?? ''))).steps;
  const index = steps.findIndex((step) => /\bnpm ci\b/u.test(step.run ?? ''));
  const previous = steps[index - 1];
  steps.splice(index - 1, 1);
  assert.equal(check(good), false);
  steps.splice(index - 1, 0, { ...previous, 'continue-on-error': true });
  assert.equal(check(good), false);
});

test('Socket.IO resolves the reviewed engine.io-client fork and its range accepts the version', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const root = createRequire(join(process.cwd(), 'package.json'));
  const socket = createRequire(root.resolve('socket.io-client/package.json'));
  const rootEngine = root.resolve('engine.io-client/package.json');
  const socketEngine = socket.resolve('engine.io-client/package.json');
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  const version = JSON.parse(readFileSync(rootEngine, 'utf8')).version;
  const socketManifest = JSON.parse(readFileSync(root.resolve('socket.io-client/package.json'), 'utf8'));
  assert.equal(manifest.overrides['engine.io-client'], '$engine.io-client');
  assert.match(manifest.devDependencies['engine.io-client'], /^file:vendor\//u);
  assert.equal(socketEngine, rootEngine);
  assert.equal(require('semver').satisfies(version, socketManifest.dependencies['engine.io-client']), true);
});

test('production workflow verifies security forks before each root npm install', () => {
  const source = readFileSync('.github/workflows/production-deploy.yml', 'utf8');
  const check = (text) => {
    const workflow = yaml.load(text, { schema: yaml.JSON_SCHEMA });
    const installs = Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? [])
      .filter((step) => typeof step.run === 'string' && /^\s*npm ci\s*$/mu.test(step.run));
    return installs.length === 3 && installs.every((step) => {
      const lines = step.run.trim().split('\n');
      const at = lines.findIndex((line) => line.trim() === 'npm ci');
      return lines[0].trim() === 'set -euo pipefail' && at > 0 &&
        lines[at - 1].trim() === 'python3 scripts/rebuild-security-vendors.py' &&
        step['continue-on-error'] === undefined;
    });
  };
  assert.ok(check(source));
  assert.equal(check(source.replace('python3 scripts/rebuild-security-vendors.py\n          npm ci', 'npm ci')), false);
  assert.equal(check(source.replace('python3 scripts/rebuild-security-vendors.py\n          npm ci', 'python3 scripts/rebuild-security-vendors.py || true\n          npm ci')), false);
});

test('both image builds enforce the pinned security verification stage', async () => {
  const { vendorDockerViolations } = await import('./security-vendor-docker-contract.mjs');
  for (const path of ['Dockerfile', 'ops/nomad/api.Dockerfile']) {
    const source = readFileSync(path, 'utf8');
    assert.deepEqual(vendorDockerViolations(source), []);
    for (const mutation of [
      source.replace('COPY --from=security-vendor-verification /security-vendor-verified /security-vendor-verified', ''),
      source.replace('python3 scripts/rebuild-security-vendors.py && touch', 'true && touch'),
      source.replace('RUN --network=none python3 scripts/rebuild-security-vendors.py', 'RUN python3 scripts/rebuild-security-vendors.py'),
      source.replace('sha256:ae14d4ce8771606477a81446e7ef429edd6762305fc50c84507c1041fa8285d1', 'sha256:' + '0'.repeat(64)),
    ]) assert.notDeepEqual(vendorDockerViolations(mutation), []);
  }
});
