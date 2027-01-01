#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";
import { backendUnitShardingViolations, coverageWorkflowViolations, ciVmRunner, nativeRunnerEnvironment } from "./ci/review-ci/backend-unit-contract.mjs";

// Control flow is reviewed as a whole, not inferred from command substrings.
// Seal both small supervisors and their ownership token; runtime proofs exercise real children.
const staticQualitySeals = {
  runner: ["ops/ci/static-quality-runner.mts", "32ea820d5511ef5ea6085db90c35368fbbdc2e8469da0e22aeeb2f23001dfdca"],
  root: ["ops/ci/static-quality-root.sh", "71b679bad5b5dbf2beed65fe35d31c82280f357dc615f8be3a955f3f5e2075d1"],
  keeper: ["ops/ci/static-quality-group-keeper.mts", "00714c251fe0d678e8d11489d47cdb1c1fd75d0a27ae76116040d815d19d4302"],
};
function shellLines(run) {
  return typeof run === "string" ? run.split("\n").map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#")) : [];
}
function exactShell(run, expected) {
  const lines = shellLines(run);
  return lines.length === expected.length && lines.every((line, index) => line === expected[index]);
}
export function releaseGateCiViolations(source, assets) {
  let doc;
  try { doc = loadYaml(source); } catch { return ["invalid YAML for release controller gate"]; }
  const job = doc?.jobs?.static_quality;
  const steps = job?.steps;
  const fail = ["Static architecture and quality must run the system Python 3.12, hash-locked root controller gate on a disposable GitHub runner"];
  if (job?.name !== "Static architecture and quality" || job["runs-on"] !== ciVmRunner ||
      job.needs !== undefined || job.if !== undefined || job["continue-on-error"] !== undefined ||
      job.environment !== undefined || Object.keys(doc.env ?? {}).some((key) => key !== "DATABASE_URL") ||
      job.env !== undefined ||
      doc.defaults !== undefined || job.defaults !== undefined ||
      !Array.isArray(steps)) return fail;
  const checkout = steps[0], gate = steps[1], node = steps[2], install = steps[3];
  const prisma = steps[4], hetzner = steps[5], proof = steps[6], integration = steps[7], join = steps[8];
  const safe = (step, keys) => step && Object.keys(step).every((key) => keys.includes(key)) &&
    (step.shell === undefined || step.shell === "bash");
  if (steps.length !== 9 ||
      !safe(checkout, ["name", "uses", "with"]) ||
      checkout.uses !== "actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10" ||
      Object.keys(checkout.with ?? {}).length !== 2 ||
      checkout.with?.ref !== "${{ github.sha }}" || checkout.with?.["persist-credentials"] !== false ||
      !safe(gate, ["name", "run", "env", "shell"]) || Object.keys(gate.env ?? {}).length !== 3 ||
      gate.env?.RELEASE_GATE_VENV !== "${{ runner.temp }}/release-gate-venv" ||
      gate.env?.CI_NATIVE_RUNNER !== nativeRunnerEnvironment.CI_NATIVE_RUNNER ||
      gate.env?.CI_NATIVE_ENVIRONMENT !== nativeRunnerEnvironment.CI_NATIVE_ENVIRONMENT ||
      !safe(node, ["name", "uses", "with"]) ||
      node.uses !== "actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e" ||
      Object.keys(node.with ?? {}).length !== 2 || node.with?.["node-version"] !== "24.22.3" || node.with?.cache !== "npm" ||
      ![install, prisma, hetzner, proof, integration].every((step) => safe(step, ["name", "run", "shell"])) ||
      !safe(join, ["name", "run", "shell", "env"]) || Object.keys(join.env ?? {}).length !== 1 ||
      join.env?.NODE_OPTIONS !== "--max-old-space-size=4096" ||
      /\$\{\{\s*secrets\./u.test(JSON.stringify({ env: doc.env, job }))) return fail;
  // Preparation must finish before any npm lifecycle runs, with identical snapshot geometry.
  const expected = [
    "set -euo pipefail",
    "test \"${GITHUB_ACTIONS:-}\" = true",
    "test \"${RUNNER_ENVIRONMENT:-}\" = \"$CI_NATIVE_ENVIRONMENT\"",
    "case \"$CI_NATIVE_RUNNER:$CI_NATIVE_ENVIRONMENT\" in",
    "ubuntu-24.04:github-hosted) ;;",
    "*) printf 'Unsupported native CI runner\\n' >&2; exit 1 ;;",
    "esac",
    "test \"$(id -u)\" -ne 0",
    "test \"${RUNNER_OS:-}:${RUNNER_ARCH:-}\" = Linux:X64",
    ". /etc/os-release",
    "test \"$ID:$VERSION_ID\" = ubuntu:24.04",
    "command -v shellcheck",
    "docker compose version",
    "docker pull postgres@sha256:5a5a84b19854a9ffaa54082c166ff4ec27473a361e496e5ea167f298f2da9722",
    "/usr/bin/python3.12 -m venv --copies \"$RELEASE_GATE_VENV\"",
    "\"$RELEASE_GATE_VENV/bin/python3\" -m pip install --require-hashes -r ops/release/hetzner/requirements.txt",
    "sudo test ! -e /root/social-monitor-release-contract-tests",
    "sudo mkdir -p /root/social-monitor-release-contract-tests/ops/release /root/social-monitor-release-contract-tests/node_modules",
    "sudo cp -R ops/release/hetzner /root/social-monitor-release-contract-tests/ops/release/",
    "sudo cp -R ops/ci /root/social-monitor-release-contract-tests/ops/",
    "sudo mkdir -p /root/social-monitor-release-contract-tests/prisma",
    "sudo cp -R prisma/migrations /root/social-monitor-release-contract-tests/prisma/",
    "sudo mkdir -p /root/social-monitor-release-contract-tests/.github/workflows",
    "sudo cp .github/workflows/pull-request.yml /root/social-monitor-release-contract-tests/.github/workflows/",
    "sudo mkdir -p /root/social-monitor-release-contract-tests/ops/deploy /root/social-monitor-release-contract-tests/scripts/sql",
    "sudo cp ops/deploy/reader-summary-publication-pre-migration.sql /root/social-monitor-release-contract-tests/ops/deploy/",
    "sudo cp ops/deploy/reader-summary-publication-post-migration.sql /root/social-monitor-release-contract-tests/ops/deploy/",
    "sudo mkdir -p /root/social-monitor-release-contract-tests/ops/deploy/production-runtime",
    "sudo cp ops/deploy/production-runtime/compose.jev-child-init.yml /root/social-monitor-release-contract-tests/ops/deploy/production-runtime/",
    "sudo cp ops/deploy/production-runtime/x-launch-guard.py /root/social-monitor-release-contract-tests/ops/deploy/production-runtime/",
    "sudo cp scripts/sql/reader-summary-publication-tenant-ownership.sql /root/social-monitor-release-contract-tests/scripts/sql/",
    "sudo cp -R \"$RELEASE_GATE_VENV\" /root/social-monitor-release-contract-tests/python",
    "sudo test -f /root/social-monitor-release-contract-tests/ops/ci/static-quality-root.sh",
    "sudo test ! -L /root/social-monitor-release-contract-tests/ops/ci/static-quality-root.sh",
    "sudo chmod -R go-w /root/social-monitor-release-contract-tests",
  ];
  const staticCommands = [
    "npm --prefix scripts/readme-preview ci --ignore-scripts",
    "npm --prefix scripts/readme-preview run typecheck",
    "npx eslint .", "npx tsc --noEmit", "npx tsc -p ops/ci/tsconfig.historical-bootstrap.json",
    "npm run check:architecture", "npm run check:code-quality", "npm run check:source-line-cap",
    "npm run check:persistence-readiness", "npm run check:observability", "npm run check:review-ci",
    "node --test scripts/ci/*.test.mjs",
  ];
  const launch = "node --experimental-strip-types ops/ci/static-quality-runner.mts <<'STATIC_QUALITY'";
  if (!exactShell(gate.run, expected) || !exactShell(install.run, ["npm ci"]) ||
      !exactShell(prisma.run, ["npm run prisma:generate"]) ||
      !exactShell(hetzner.run, ["set -euo pipefail", "npm run check:hetzner-release-typecheck", "npm run check:hetzner-release-tests"]) ||
      !exactShell(integration.run, ["set -euo pipefail",
        "docker pull postgres@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f",
        "docker pull rabbitmq@sha256:c601bbed8c3138c74d13439d1db867c106ec76029c3c9e458c11e18c3de25b2e",
        "docker pull node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530",
        "npm run check:reader-summary-outbox-integration"]) ||
      !exactShell(proof.run, ["set -euo pipefail", "npx tsc -p ops/ci/tsconfig.static-quality.json",
        "bash -n ops/ci/static-quality-root.sh", "shellcheck ops/ci/static-quality-root.sh",
        "node --experimental-strip-types --test ops/ci/static-quality-runner.test.mts",
        "node --test scripts/ci/check-release-gate-ci.test.mjs",
        "node --test scripts/ci/reader-summary-outbox-ci.test.mjs"]) ||
      !exactShell(join.run, ["set -euo pipefail", launch, "set -euo pipefail", ...staticCommands, "STATIC_QUALITY"])) return fail;
  const runs = Object.values(doc.jobs ?? {}).flatMap((candidate) =>
    Array.isArray(candidate?.steps) ? candidate.steps : [])
    .filter((step) => typeof step?.run === "string").map((step) => step.run);
  const unique = [...expected.filter((line) => line.startsWith("sudo cp ")),
    "ops/ci/static-quality-runner.mts"];
  if (runs.reduce((count, run) => count + run.split("static-quality-root.sh").length - 1, 0) !== 4 ||
      unique.some((command) => runs.reduce((count, run) => count + run.split(command).length - 1, 0) !== 1) ||
      runs.some((run) => ["ops/release/hetzner/check.sh", "release-e2e-driver_test.py",
        "release-e2e-fixture/operator_test.py", "release-database-plan_test.py"].some((path) => run.includes(path)))) return fail;
  try {
    for (const [key, [path, digest]] of Object.entries(staticQualitySeals)) {
      if (assets === undefined && !lstatSync(path).isFile()) return fail;
      const content = assets === undefined ? readFileSync(path, "utf8") : assets[key];
      if (typeof content !== "string" || createHash("sha256").update(content).digest("hex") !== digest) return fail;
    }
  } catch { return fail; }
  return [];
}

export function hetznerReleaseCiViolations(source, scripts) {
  const fail = ["Static architecture and quality must run the exact unconditional Hetzner strict typecheck and native tests once after Node 24.22.3 and npm ci"];
  const expected = {
    "check:hetzner-release-typecheck": "tsc -p scripts/ci/tsconfig.hetzner-release.json",
    "check:hetzner-release-tests": "node --experimental-strip-types --test scripts/ci/hetzner-release-client.test.mjs scripts/ci/hetzner-x-release.test.mts scripts/ci/hetzner-release-authority.test.mts scripts/ci/hetzner-release-observe.test.mts scripts/ci/hetzner-release-migration.test.mts scripts/ci/preliminary-web-admission.test.mts scripts/ci/hetzner-release-preflight.test.mts scripts/ci/hetzner-release-host-denials.test.mts scripts/ci/review-ci/release-workflow-contract.test.mts scripts/ci/review-ci/candidate-workflow-contract.test.mts scripts/ci/candidate-runtime.test.mts",
    "check:hetzner-release-contract": "node --experimental-strip-types scripts/ci/check-hetzner-release-workflow.mts",
  };
  if (Object.entries(expected).some(([key, value]) => scripts?.[key] !== value)) return fail;
  let doc;
  try { doc = loadYaml(source); } catch { return fail; }
  const job = doc?.jobs?.static_quality;
  const steps = job?.steps;
  if (!Array.isArray(steps) || job.if !== undefined || job.needs !== undefined ||
      job["continue-on-error"] !== undefined || doc.defaults !== undefined ||
      job.defaults !== undefined) return fail;
  const nodes = steps.filter((step) => step.uses === "actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e");
  const installs = steps.filter((step) => step.run?.trim() === "npm ci");
  const node = nodes[0], install = installs[0];
  if (nodes.length !== 1 || installs.length !== 1 || node.with?.["node-version"] !== "24.22.3" ||
      steps.indexOf(node) >= steps.indexOf(install)) return fail;
  const commands = ["npm run check:hetzner-release-typecheck", "npm run check:hetzner-release-tests"];
  const matches = steps.filter((step) => commands.some((command) => step.run?.includes(command)));
  const gate = matches[0];
  const safe = (step) => step.if === undefined && step["continue-on-error"] === undefined &&
    step["working-directory"] === undefined && step.env === undefined &&
    Object.keys(step).every((key) => ["name", "uses", "with", "run", "shell"].includes(key)) &&
    (step.shell === undefined || step.shell === "bash");
  if (matches.length !== 1 || steps.indexOf(gate) <= steps.indexOf(install) ||
      ![node, install, gate].every(safe) ||
      gate.run?.trim() !== ["set -euo pipefail", ...commands].join("\n")) return fail;
  for (const command of commands) {
    const occurrences = Object.values(doc.jobs ?? {}).flatMap((candidate) => candidate.steps ?? [])
      .reduce((count, step) => count + (typeof step.run === "string"
        ? step.run.split(command).length - 1 : 0), 0);
    if (occurrences !== 1) return fail;
  }
  return [];
}

export function runReviewCi() {
const workflowPath = ".github/workflows/pull-request.yml";
const workflow = readFileSync(workflowPath, "utf8");
const productionWorkflowPath = ".github/workflows/production-deploy.yml";
const productionWorkflow = readFileSync(productionWorkflowPath, "utf8");
const transitionAdmissionPath = ".github/workflows/production-transition-admission.yml";
const transitionReviewPath = ".github/workflows/production-transition-review.yml";
const transitionPublishPath = ".github/workflows/production-transition-publish.yml";
const transitionReview = readFileSync(transitionReviewPath, "utf8");
const transitionPublish = readFileSync(transitionPublishPath, "utf8");
const transitionClientPath = "ops/deploy/github-production-transition-client-lib.sh";
const transitionClient = readFileSync(transitionClientPath, "utf8");
const productionClientPath = "ops/deploy/github-production-deploy-client.sh";
const productionClient = readFileSync(productionClientPath, "utf8");
const productionForwardClient = readFileSync(
  "ops/deploy/github-production-forward-bridge-client-lib.sh",
  "utf8",
);
const forwardAuthoritySealPath =
  "ops/deploy/production-forward-bridge-authority.blobs";
const forwardAuthoritySeal = readFileSync(forwardAuthoritySealPath, "utf8");
const forwardBlobManifest = readFileSync(
  "ops/deploy/production-forward-bridge.blobs",
  "utf8",
);
const transitionProtectedPath = "ops/deploy/production-transition-protected.manifest";
const transitionProtected = readFileSync(transitionProtectedPath, "utf8");
const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const violations = [];
violations.push(...releaseGateCiViolations(workflow));
violations.push(...hetznerReleaseCiViolations(workflow, packageJson.scripts));
try {
  // Keep bare Node 22 imports of this JavaScript module free of TypeScript.
  // Only the fixed child entry point enables native type stripping.
  execFileSync(process.execPath, [
    "--experimental-strip-types", "scripts/ci/check-hetzner-release-workflow.mts",
  ], {
    timeout: 30000, maxBuffer: 65536,
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch {
  violations.push(
    ".github/workflows/hetzner-release.yml: parsed release workflow guard failed or exceeded its finite execution bounds; run npm run check:hetzner-release-contract",
  );
}
try {
  // Fixed typed entry point; preserve bare Node 22 imports of this module.
  execFileSync(process.execPath, [
    "--experimental-strip-types", "scripts/ci/check-release-candidate-workflow.mts",
  ], {
    timeout: 30000, maxBuffer: 65536,
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch {
  violations.push(
    ".github/workflows/pull-request.yml: parsed candidate workflow guard failed or exceeded its finite execution bounds; run node --experimental-strip-types scripts/ci/check-release-candidate-workflow.mts",
  );
}
const subscriptionRuntimeAuthPoolE2eCommand =
  "node --test --test-concurrency=1 apps/agent-runtime/bin/codex-auth-pool-manifest.test.mjs apps/agent-runtime/bin/codex-auth-pool-routing.test.mjs apps/agent-runtime/bin/subscription-runtime-auth-pool.e2e.test.mjs apps/agent-runtime/bin/subscription-runtime-purpose-model-policy.test.mjs apps/agent-runtime/bin/subscription-runtime-failure-details.test.mjs apps/agent-runtime/bin/pinned-codex-native-binary.test.mjs apps/agent-runtime/src/source-content-assessment-pool.test.mjs";
const dailyCursorPostgres18Command =
  "node scripts/run-with-timeout.mjs --timeout-ms 180000 --node-options --max-old-space-size=1024 -- ts-node -r tsconfig-paths/register scripts/check-reader-summary-daily-execution-cursor-postgres.ts";
const rollingReceiptTest =
  "node ops/deploy/production-runtime/rolling-summary-receipt.test.mjs";
const rollingRunTest =
  "bash ops/deploy/production-runtime/rolling-run.test.sh";
const transitionLifecycleTests = [
  "bash ops/deploy/github-production-transition-client-lib.test.sh",
  "bash ops/deploy/production-transition-admission.test.sh",
  "bash ops/deploy/production-transition-publisher-lifecycle.test.sh",
  "bash ops/deploy/production-transition-b0-bootstrap.test.sh",
  "bash ops/deploy/production-transition-b0-host-control.test.sh",
];
const forwardLifecycleTests = [
  "bash ops/deploy/production-forward-bootstrap-marker-resume.test.sh",
  "bash ops/deploy/production-forward-bridge.test.sh",
  "bash ops/deploy/github-production-deploy-client.test.sh",
  "bash ops/deploy/production-release-b-bridge-order.test.sh",
  "bash ops/deploy/rabbitmq-quorum-deploy-bridge-transition.test.sh",
];
const productionForwardShellcheckFiles = [
  "ops/deploy/social-monitor-production-deploy.sh",
  "ops/deploy/production-transition-b0-host-control.sh",
  "ops/deploy/production-transition-marker-lib.sh",
  "ops/deploy/production-forward-bridge-host-lib.sh",
  "ops/deploy/github-production-forward-bridge-client-lib.sh",
];
const productionForwardShellcheckCommand =
  `bash ops/deploy/verify-production-shellcheck-baseline.sh ${productionForwardShellcheckFiles.join(" ")}`;
const productionDeployLifecycle =
  packageJson.scripts?.["check:production-deploy-lifecycle"] ?? "";
const lifecycleRunnerCommand =
  "node --experimental-strip-types ops/ci/production-lifecycle-runner.mts";
const preservedLifecycleSerial =
  packageJson.scripts?.["check:production-deploy-lifecycle:serial"];
const lifecycleUsesRunner = productionDeployLifecycle === lifecycleRunnerCommand;
const telegramNativeCommand = "python3 -m unittest discover -s ops/deploy/telegram-channel -p 'test_*.py' && " +
  "bash -n ops/deploy/telegram-channel/telegram-channel-mode.sh ops/deploy/telegram-channel/bootstrap-binding.sh && " +
  "sh -n ops/deploy/telegram-channel/collection-entrypoint.sh && npm run check:collector-coordination-native";
const collectorCoordinationCommand = "python3 -B -m unittest discover -s ops/deploy/collector-coordination -p 'test_*.py' && " +
  "python3 -B docs/operations/collection-20261218/test-install-cascade.py && " +
  "bash -n ops/deploy/collector-coordination/coordinator-hook.sh";
const collectionOutageCommand = "node scripts/run-with-timeout.mjs --timeout-ms 90000 --clean-env --node-options \"--max-old-space-size=1024 --experimental-vm-modules\" -- " +
  "jest --config jest.config.ts --runInBand --runTestsByPath test/e2e/support/source-isolation-test-env.spec.ts test/e2e/support/source-cursor-role-router.spec.ts scripts/lib/targeted-provider-collection.spec.ts scripts/lib/clean-real-day-feed-lock-timeout.spec.ts libs/platform/persistence/src/write-retry.spec.ts scripts/lib/collection-provider-outage-lifecycle.spec.ts scripts/lib/clean-real-day-source-isolation.spec.ts libs/ingestion/adapters/source/circuit-breaker-source-fetcher.adapter.spec.ts apps/ingestion-worker/src/scan-delivery-source-scheduler.spec.ts apps/ingestion-worker/src/scan-retry-delivery-batch.spec.ts apps/ingestion-worker/src/scan-queue-retry-handoff.spec.ts test/integration/scan-retry-queue.contract.spec.ts libs/ingestion/features/execute-scan/stage-source-observations.spec.ts libs/ingestion/adapters/security/aes-gcm-staged-cursor-protector.spec.ts libs/ingestion/adapters/persistence/prisma/prisma-source-observation-cursor.spec.ts libs/ingestion/adapters/persistence/prisma/prisma-source-admission-fence.spec.ts libs/ingestion/adapters/persistence/prisma/prisma-attempt-admission-id.spec.ts libs/feed/adapters/persistence/prisma/feed-scan-admission-fence.spec.ts libs/conversation/adapters/persistence/prisma/conversation-scan-admission.spec.ts libs/ingestion/adapters/persistence/prisma/prisma-article-capture-fence.spec.ts libs/ingestion/features/execute-scan/staged-fetch-evidence.spec.ts apps/ingestion-worker/src/adapters/feed/experimental-staged-projection-progress.spec.ts libs/ingestion/domain/value-objects/source-projection-context-digest.spec.ts libs/ingestion/adapters/persistence/prisma/source-observation-batch-integrity.spec.ts libs/ingestion/adapters/persistence/scan-cursor-provider-scope.spec.ts scripts/lib/telegram-channel-checkpoint-provider.spec.ts && " +
  "node scripts/run-with-timeout.mjs --timeout-ms 225000 --clean-env --copy-env SOURCE_ISOLATION_TEST_DATABASE_URL --copy-env SOURCE_ISOLATION_TEST_PG_ROOT --copy-env SOURCE_ISOLATION_PG_REQUIRED --node-options \"--max-old-space-size=1024 --experimental-vm-modules\" -- " +
  "jest --config test/jest-e2e.config.ts --runInBand --runTestsByPath test/e2e/source-failure-isolation.e2e-spec.ts test/e2e/provider-nest-initialization.e2e-spec.ts test/e2e/source-queue-parallelism.e2e-spec.ts test/e2e/source-staging-failure-isolation.e2e-spec.ts test/e2e/source-cursor-race.e2e-spec.ts test/e2e/source-provider-cursor-isolation.e2e-spec.ts";
if (packageJson.scripts?.["check:telegram-channel-native"] !== telegramNativeCommand ||
    packageJson.scripts?.["check:collector-coordination-native"] !== collectorCoordinationCommand ||
    packageJson.scripts?.["check:provider-isolation-ledger"] !== "python3 -B -m unittest discover -s ops/deploy/provider-isolation -p 'test_*.py'" ||
    packageJson.scripts?.["check:collection-outage-lifecycle"] !== collectionOutageCommand) {
  violations.push("package.json: retain Telegram native commands and mandatory collector coordination scratch checks");
}
if (!(packageJson.scripts?.["check:code-quality"] ?? "").split(" && ").includes("npm run check:collection-outage-lifecycle")) {
  violations.push("package.json: run collection outage isolation in the quality gate");
}
const providerInitializationCommand = 'node scripts/run-with-timeout.mjs --timeout-ms 90000 --clean-env --node-options "--max-old-space-size=1024 --experimental-vm-modules" -- jest --config jest.config.ts --runInBand --runTestsByPath test/e2e/support/provider-initialization-test-env.spec.ts scripts/lib/clean-real-day-provider-initialization.spec.ts scripts/lib/clean-real-day-unknown-execution.spec.ts scripts/lib/provider-collection-observability.spec.ts libs/ingestion/interfaces/source/source-provider-registry.providers.spec.ts libs/ingestion/adapters/source/circuit-breaker-source-fetcher.adapter.spec.ts && ' +
  'node scripts/run-with-timeout.mjs --timeout-ms 90000 --clean-env --node-options "--max-old-space-size=1024 --experimental-vm-modules" -- jest --config test/jest-e2e.config.ts --runInBand --runTestsByPath test/e2e/provider-initialization-isolation.e2e-spec.ts test/e2e/provider-nest-reddit-isolation.e2e-spec.ts test/e2e/provider-circuit-isolation.e2e-spec.ts';
if (packageJson.scripts?.["check:provider-initialization-isolation"] !== providerInitializationCommand) {
  violations.push("package.json: retain provider initialization unit and E2E checks");
}
if (!(packageJson.scripts?.["check:code-quality"] ?? "").split(" && ").includes("npm run check:provider-initialization-isolation")) {
  violations.push("package.json: run provider initialization isolation in the quality gate");
}
if (lifecycleUsesRunner || preservedLifecycleSerial !== undefined) {
  const typedCheck = "tsc --project ops/ci/tsconfig.production-lifecycle.json && " +
    "node --experimental-strip-types --test --test-name-pattern='actual registry' ops/ci/production-lifecycle-runner.test.mts && " +
    "node --experimental-strip-types --test ops/deploy/provider-isolation/run-contained-test.test.mts";
  if (!lifecycleUsesRunner || typeof preservedLifecycleSerial !== "string" ||
      preservedLifecycleSerial.split(" && ").length !== 29 ||
      preservedLifecycleSerial.split(" && ").filter((command) =>
        command === "bash ops/deploy/reader-posts-proxy-readiness.test.sh").length !== 1 ||
      packageJson.scripts?.["check:production-lifecycle-runner"] !== typedCheck ||
      packageJson.scripts?.["check:production-lifecycle-runner:containment"] !==
        "node --experimental-strip-types --test ops/ci/production-lifecycle-runner.test.mts && " +
        "SOURCE_CONTAINMENT_CGROUP_TEST=1 node --experimental-strip-types --test ops/deploy/provider-isolation/run-contained-test.test.mts" ||
      packageJson.scripts?.["check:code-quality"] !==
        "node scripts/check-code-quality.mjs && npm run check:production-lifecycle-runner && npm run check:telegram-channel-native && npm run check:collection-outage-lifecycle && npm run check:provider-initialization-isolation") {
    violations.push("package.json: typed lifecycle must retain all 29 serial commands and run portable registry checks plus mandatory native containment and Telegram native checks, including the collection outage lifecycle");
  }
}
const productionDeployLifecycleCommands = lifecycleUsesRunner
  ? (typeof preservedLifecycleSerial === "string" ? preservedLifecycleSerial.split(" && ") : [])
  : productionDeployLifecycle.split(" && ");

const forwardAuthorityPaths = [
  "ops/deploy/deploy-control-bridge-lib.sh",
  "ops/deploy/production-forward-bridge-host-lib.sh",
  "ops/deploy/production-forward-bridge.blobs",
  "ops/deploy/production-transition-b0-host-control.sh",
  "ops/deploy/production-transition-marker-lib.sh",
];
const expectedForwardAuthoritySeal = forwardAuthorityPaths.map((path) => {
  const blob = execFileSync("git", ["hash-object", "--no-filters", path], {
    encoding: "utf8",
  }).trim();
  return `100644 ${blob} ${path}`;
}).join("\n") + "\n";
const sealBlob = execFileSync(
  "git",
  ["hash-object", "--no-filters", forwardAuthoritySealPath],
  { encoding: "utf8" },
).trim();
if (
  forwardAuthoritySeal !== expectedForwardAuthoritySeal ||
  forwardBlobManifest.includes(forwardAuthoritySealPath) ||
  !productionForwardClient.includes(
    `PRODUCTION_FORWARD_AUTHORITY_SEAL_BLOB=${sealBlob}`,
  )
) {
  violations.push(
    `${forwardAuthoritySealPath}: must exactly seal the sorted B authority blobs, stay outside the B manifest, and be pinned by the client`,
  );
}
const sealCheckout = lstatSync(forwardAuthoritySealPath);
if (!sealCheckout.isFile() || sealCheckout.isSymbolicLink()) {
  violations.push(`${forwardAuthoritySealPath}: must be a regular checkout file`);
}

const protectedLines = transitionProtected.trimEnd().split("\n");
const protectedSpecs = protectedLines.slice(1);
const expectedProtectedSpecs = [
  "100644:.github/workflows/production-deploy.yml",
  "100644:.github/workflows/production-transition-publish.yml",
  "100644:.github/workflows/production-transition-review.yml",
  "100644:ops/deploy/deploy-control-lib.sh",
  "100755:ops/deploy/github-production-deploy-client.sh",
  "100644:ops/deploy/github-production-transition-client-lib.sh",
  "100755:ops/deploy/github-production-transition-client-lib.test.sh",
  "100644:ops/deploy/production-deploy-history-lib.sh",
  "100755:ops/deploy/production-transition-admission.sh",
  "100755:ops/deploy/production-transition-admission.test.sh",
  "100644:ops/deploy/production-transition-b0-host-control.sh",
  "100755:ops/deploy/production-transition-b0-host-control.test.sh",
  "100644:ops/deploy/production-transition-canonical-lib.sh",
  "100644:ops/deploy/production-transition-marker-lib.sh",
  "100644:ops/deploy/production-transition-protected.manifest",
  "100755:ops/deploy/production-transition-publisher-lifecycle.test.sh",
  "100755:ops/deploy/production-transition-publisher.sh",
  "100644:ops/deploy/production-transition-review-lib.sh",
  "100644:ops/deploy/production-transition-review.allowed_signers",
  "100644:ops/deploy/production-transition-review.anchor",
  "100755:ops/deploy/production-transition-reviewer.sh",
  "100755:ops/deploy/production-transition-reviewer.test.sh",
  "100755:ops/deploy/production-transition-runtime-resume.test.sh",
  "100644:ops/deploy/production-transition-target-lib.sh",
  "100644:ops/deploy/production-transition-target.allowed_signers",
  "100644:ops/deploy/production-transition-target.anchor",
  "100644:ops/deploy/social-monitor-production-deploy.sh",
  "100755:ops/deploy/social-monitor-production-deploy.test.sh",
  "100644:ops/deploy/social-monitor-production-ssh-wrapper.sh",
  "100755:ops/deploy/social-monitor-production-ssh-wrapper.test.sh",
];
const protectedPaths = protectedSpecs.map((line) => line.split(":", 2)[1]);
if (
  protectedLines[0] !==
    "version=social-monitor-production-transition-protected-paths-v1" ||
  protectedPaths.some((path) => path === undefined) ||
  protectedPaths.some((path, index) => index > 0 && protectedPaths[index - 1] >= path) ||
  new Set(protectedPaths).size !== protectedPaths.length ||
  protectedSpecs.join("\n") !== expectedProtectedSpecs.join("\n")
) {
  violations.push(
    `${transitionProtectedPath}: mode:path rows must equal the exact canonical frozen-control set`,
  );
}

for (const spec of expectedProtectedSpecs) {
  const [expectedMode, path] = spec.split(":", 2);
  let trackedEntry = "";
  try {
    trackedEntry = execFileSync("git", ["ls-files", "--stage", "--", path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  } catch {
    violations.push(`${transitionProtectedPath}: frozen control is not tracked: ${path}`);
    continue;
  }
  const trackedMatch = trackedEntry.match(/^(100644|100755) [0-9a-f]{40} 0\t(.+)$/u);
  if (
    trackedMatch === null ||
    trackedMatch[1] !== expectedMode ||
    trackedMatch[2] !== path
  ) {
    violations.push(
      `${transitionProtectedPath}: frozen control is not one regular tracked file with mode ${expectedMode}: ${path}`,
    );
    continue;
  }
  let checkout;
  try {
    checkout = lstatSync(path);
  } catch {
    violations.push(`${transitionProtectedPath}: frozen control is absent from checkout: ${path}`);
    continue;
  }
  if (!checkout.isFile() || checkout.isSymbolicLink()) {
    violations.push(`${transitionProtectedPath}: frozen control is not a regular checkout file: ${path}`);
    continue;
  }
  const checkoutMode = (checkout.mode & 0o111) === 0 ? "100644" : "100755";
  if (checkoutMode !== expectedMode) {
    violations.push(
      `${transitionProtectedPath}: frozen control mode differs for ${path}: expected ${expectedMode}, got ${checkoutMode}`,
    );
  }
}

for (const [path, source] of [
  ["ops/deploy/production-transition-canonical-lib.sh", readFileSync("ops/deploy/production-transition-canonical-lib.sh", "utf8")],
  ["ops/deploy/production-transition-admission.sh", readFileSync("ops/deploy/production-transition-admission.sh", "utf8")],
  ["ops/deploy/production-transition-b0-host-control.sh", readFileSync("ops/deploy/production-transition-b0-host-control.sh", "utf8")],
]) {
  if (
    !source.includes("production-transition-protected.manifest") &&
    !source.includes("production_transition_protected_manifest")
  ) {
    violations.push(`${path}: must consume the canonical protected path manifest`);
  }
}

try {
  lstatSync(transitionAdmissionPath);
  violations.push(
    `${transitionAdmissionPath}: circular target-controlled admission workflow must be absent`,
  );
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

for (const [path, source] of [
  [transitionClientPath, transitionClient],
  [productionClientPath, productionClient],
]) {
  for (const prohibited of [
    "admit-transition",
    "actions/workflows",
    "actions/runs",
    "workflow_runs",
    "production_transition_admission_dispatch",
    "production_transition_admit_via_protected_main",
  ]) {
    if (source.includes(prohibited)) {
      violations.push(`${path}: obsolete workflow-controlled admission remains: ${prohibited}`);
    }
  }
}
if (
  !transitionClient.includes("--method GET") ||
  transitionClient.includes("--method POST") ||
  !transitionClient.includes(
    '"repos/$PRODUCTION_TRANSITION_MAIN_REPOSITORY/git/ref/heads/$PRODUCTION_TRANSITION_MAIN_BRANCH"',
  ) ||
  !/observed_main=\$\(production_transition_observe_main_sha\)\n\s+\[\[ \$observed_main == "\$target" \]\] \|\|\n\s+fail 'protected main is not the exact published transition target'\n\s+run_remote deploy-transition "\$target"/u.test(
    transitionClient,
  ) ||
  transitionClient.match(/run_remote deploy-transition "\$target"/gu)?.length !== 1
) {
  violations.push(
    `${transitionClientPath}: activation must perform one read-only exact-main observation immediately before one trusted-host deploy-transition`,
  );
}
if (
  !transitionReview.includes(
    "secrets.PRODUCTION_TRANSITION_REVIEW_SIGNING_KEY",
  ) ||
  transitionReview.includes("PRODUCTION_TRANSITION_TARGET_SIGNING_KEY") ||
  !transitionPublish.includes(
    "secrets.PRODUCTION_TRANSITION_TARGET_SIGNING_KEY",
  ) ||
  transitionPublish.includes("PRODUCTION_TRANSITION_REVIEW_SIGNING_KEY") ||
  transitionReview.includes("PRODUCTION_TRANSITION_REVIEW_PRIVATE_KEY") ||
  transitionPublish.includes("PRODUCTION_TRANSITION_TARGET_PRIVATE_KEY")
) {
  violations.push("production transition workflows must keep review and target signing authorities separate");
}
for (const [path, source] of [
  [transitionReviewPath, transitionReview],
  [transitionPublishPath, transitionPublish],
]) {
  for (const match of source.matchAll(/^\s*uses:\s+([^@\s]+)@([^\s]+)$/gm)) {
    if (!/^[0-9a-f]{40}$/.test(match[2])) {
      violations.push(`${path}: ${match[1]} must be pinned to a full commit SHA`);
    }
  }
}

if (
  packageJson.scripts?.["check:subscription-runtime-auth-pool-e2e"] !==
  subscriptionRuntimeAuthPoolE2eCommand
) {
  violations.push(
    "package.json: subscription runtime auth-pool e2e must enumerate only the reviewed deterministic sandbox tests",
  );
}
for (const command of [rollingReceiptTest, rollingRunTest]) {
  if (
    !productionDeployLifecycleCommands.includes(command) ||
    !productionWorkflow.includes(command)
  ) {
    violations.push(
      `production rolling contract test must run in lifecycle script and workflow: ${command}`,
    );
  }
}
for (const command of transitionLifecycleTests) {
  const occurrences = productionDeployLifecycleCommands.filter(
    (candidate) => candidate === command,
  ).length;
  if (occurrences !== 1) {
    violations.push(
      `package.json: production transition lifecycle must contain exactly one exact command: ${command}`,
    );
  }
}
for (const command of forwardLifecycleTests) {
  const occurrences = productionDeployLifecycleCommands.filter(
    (candidate) => candidate === command,
  ).length;
  if (occurrences !== 1) {
    violations.push(
      `package.json: production forward lifecycle must contain exactly one exact command: ${command}`,
    );
  }
}
if (productionDeployLifecycleCommands[0] !== productionForwardShellcheckCommand) {
  violations.push(
    "package.json: production forward ShellCheck command must use the exact required authority inventory",
  );
}
const productionWorkflowShellcheckMatch = productionWorkflow.match(
  /^\s*deploy_shell_files=\(\n([\s\S]*?)^\s*\)\n/m,
);
const productionWorkflowShellcheckFiles =
  productionWorkflowShellcheckMatch?.[1].trim().split(/\s+/u) ?? [];
for (const shellAuthority of productionForwardShellcheckFiles.slice(1)) {
  if (!productionWorkflowShellcheckFiles.includes(shellAuthority)) {
    violations.push(
      `production forward shell authority must be in the production workflow ShellCheck inventory: ${shellAuthority}`,
    );
  }
}
if (
  packageJson.scripts?.["check:reader-summary-daily-execution-cursor-postgres18"] !==
  dailyCursorPostgres18Command
) {
  violations.push(
    "package.json: daily execution cursor PostgreSQL 18 checker must remain timeout-bounded and executable",
  );
}

const pairedSelectorCommandViolations = (scripts) =>
  scripts?.["check:reader-paired-experiment"] ===
  "node scripts/run-with-timeout.mjs --timeout-ms 180000 --node-options --max-old-space-size=1536 -- node --test --test-concurrency=1 scripts/evals/reader-paired-experiment/*.test.cjs"
    ? [] : ["package.json: paired selector tests must remain serial, heap- and timeout-bounded with the full CJS inventory"];
violations.push(...pairedSelectorCommandViolations(packageJson.scripts));

const findJob = (source, jobId) => source.match(
  new RegExp(
    `^  ${jobId}:\\n([\\s\\S]*?)(?=^  [a-z][a-z0-9_]*:|(?![\\s\\S]))`,
    "m",
  ),
)?.[1];

violations.push(...backendUnitShardingViolations(workflow));
violations.push(...coverageWorkflowViolations(readFileSync(".github/workflows/coverage.yml", "utf8")));

const transitionReviewJob = findJob(transitionReview, "review");
const transitionPublisherJob = findJob(transitionPublish, "publish");
const transitionActivationJob = findJob(transitionPublish, "activate");

if (
  transitionReviewJob === undefined ||
  !transitionReviewJob.includes("environment: production") ||
  !transitionReviewJob.includes(
    "REVIEW_PRIVATE_KEY: ${{ secrets.PRODUCTION_TRANSITION_REVIEW_SIGNING_KEY }}",
  ) ||
  !transitionReviewJob.includes(
    "git config user.name 'social-monitor-transition-review'",
  ) ||
  !transitionReviewJob.includes(
    "git config user.email 'social-monitor-transition-review@users.noreply.github.com'",
  )
) {
  violations.push(
    `${transitionReviewPath}: review must receive only its production signing secret and configure deterministic commit identity`,
  );
}

if (
  !transitionPublish.includes("\npermissions: {}\n") ||
  transitionPublisherJob === undefined ||
  !/^ {4}permissions:\n {6}actions: read\n {6}contents: write\n(?= {4}\S)/mu.test(
    transitionPublisherJob,
  ) ||
  !transitionPublisherJob.includes(
    "outputs:\n      target_sha: ${{ steps.publish_target.outputs.target_sha }}",
  ) ||
  !transitionPublisherJob.includes("id: publish_target") ||
  !/production-transition-publisher\.sh publish "\$target"\n\s+printf 'target_sha=%s\\n' "\$target" >> "\$GITHUB_OUTPUT"/u.test(
    transitionPublisherJob,
  ) ||
  transitionPublisherJob.match(
    /target_sha: \$\{\{ steps\.publish_target\.outputs\.target_sha \}\}/gu,
  )?.length !== 1 ||
  transitionPublisherJob.match(
    /printf 'target_sha=%s\\n' "\$target" >> "\$GITHUB_OUTPUT"/gu,
  )?.length !== 1
) {
  violations.push(
    `${transitionPublishPath}: publish must expose the one verified, atomically published target as its exact job output`,
  );
}

for (const prohibited of [
  "PRODUCTION_SSH_PRIVATE_KEY",
  "PRODUCTION_SSH_KNOWN_HOSTS",
  "DEPLOY_HOST:",
  "DEPLOY_USER:",
  "deploy-transition",
]) {
  if (transitionPublisherJob?.includes(prohibited)) {
    violations.push(
      `${transitionPublishPath}: publish job must not receive production activation authority: ${prohibited}`,
    );
  }
}
if (
  !transitionPublisherJob?.includes("environment: production") ||
  !transitionPublisherJob.includes(
    "git config user.name 'social-monitor-transition-publisher'",
  ) ||
  !transitionPublisherJob.includes(
    "git config user.email 'social-monitor-transition-publisher@users.noreply.github.com'",
  )
) {
  violations.push(
    `${transitionPublishPath}: publisher must receive its production signing secret and configure deterministic commit identity`,
  );
}
for (const [authority, token, owner] of [
  [
    "PRODUCTION_TRANSITION_TARGET_SIGNING_KEY",
    "TARGET_PRIVATE_KEY: ${{ secrets.PRODUCTION_TRANSITION_TARGET_SIGNING_KEY }}",
    transitionPublisherJob,
  ],
  ["PRODUCTION_SSH_PRIVATE_KEY", "PRODUCTION_SSH_PRIVATE_KEY", transitionActivationJob],
  ["PRODUCTION_SSH_KNOWN_HOSTS", "PRODUCTION_SSH_KNOWN_HOSTS", transitionActivationJob],
]) {
  if (
    transitionPublish.split(token).length !== 2 ||
    !owner?.includes(authority)
  ) {
    violations.push(
      `${transitionPublishPath}: ${authority} must be exposed exactly once and only to its authorized job`,
    );
  }
}

const transitionActivationRequired = [
  "needs: publish",
  "environment: production",
  "permissions:\n      contents: read",
  "ref: ${{ github.sha }}",
  "persist-credentials: false",
  "TARGET_SHA: ${{ needs.publish.outputs.target_sha }}",
  '[[ "$TARGET_SHA" =~ ^[0-9a-f]{40}$ ]]',
  '[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]',
  "DEPLOY_KEY: ${{ secrets.PRODUCTION_SSH_PRIVATE_KEY }}",
  "KNOWN_HOSTS: ${{ secrets.PRODUCTION_SSH_KNOWN_HOSTS }}",
  "GH_TOKEN: ${{ github.token }}",
  "DEPLOY_HOST: ${{ vars.PRODUCTION_SSH_HOST }}",
  "DEPLOY_USER: ${{ vars.PRODUCTION_SSH_USER }}",
  "run: bash ops/deploy/github-production-deploy-client.sh configure",
];
for (const fragment of transitionActivationRequired) {
  if (!transitionActivationJob?.includes(fragment)) {
    violations.push(
      `${transitionPublishPath}: independently authorized activation job missing "${fragment}"`,
    );
  }
}
const transitionActivationOrder = [
  "ref: ${{ github.sha }}",
  '[[ "$TARGET_SHA" =~ ^[0-9a-f]{40}$ ]]',
  "run: bash ops/deploy/github-production-deploy-client.sh configure",
  'deploy-transition "$TARGET_SHA"',
  "if: always()",
].map((fragment) => transitionActivationJob?.indexOf(fragment) ?? -1);
if (
  transitionActivationJob === undefined ||
  !/^ {4}permissions:\n {6}contents: read\n(?= {4}\S)/mu.test(
    transitionActivationJob,
  ) ||
  /\n {6}[a-z-]+: write(?:\n|$)/u.test(transitionActivationJob) ||
  transitionActivationJob.includes("PRODUCTION_TRANSITION_TARGET_PRIVATE_KEY") ||
  transitionActivationJob.includes("PRODUCTION_TRANSITION_TARGET_SIGNING_KEY") ||
  transitionActivationJob.match(
    /\$\{\{ needs\.publish\.outputs\.target_sha \}\}/gu,
  )?.length !== 2 ||
  transitionActivationJob.match(
    /deploy-transition "\$TARGET_SHA"/gu,
  )?.length !== 1 ||
  transitionActivationJob.match(
    /run: bash ops\/deploy\/github-production-deploy-client\.sh configure/gu,
  )?.length !== 1 ||
  transitionActivationJob.match(
    /run: bash ops\/deploy\/github-production-deploy-client\.sh cleanup/gu,
  )?.length !== 1 ||
  transitionActivationJob.match(
    /uses: actions\/checkout@[0-9a-f]{40}/gu,
  )?.length !== 1 ||
  transitionActivationOrder.some(
    (position, index) =>
      position < 0 ||
      (index > 0 && position <= transitionActivationOrder[index - 1]),
  ) ||
  /github-production-deploy-client\.sh\s+deploy\s/u.test(
    transitionActivationJob,
  ) ||
  !/if: always\(\)\n\s+shell: bash\n\s+run: bash ops\/deploy\/github-production-deploy-client\.sh cleanup/u.test(
    transitionActivationJob,
  )
) {
  violations.push(
    `${transitionPublishPath}: activation must use frozen B0 code and read-only GitHub authority to invoke one exact deploy-transition, then always clean up SSH`,
  );
}

// Parse the Flutter stanza semantically; retain the stable version-file contract.
const flutterCacheViolations = (source) => {
  let doc;
  try { doc = loadYaml(source); } catch { return ["invalid Flutter workflow YAML"]; }
  const steps = doc?.jobs?.frontend?.steps;
  if (!Array.isArray(steps)) return ["missing Flutter steps"];
  const setups = steps.filter((step) => typeof step?.uses === "string" && step.uses.startsWith("subosito/flutter-action@"));
  const versions = steps.filter((step) => step?.id === "flutter_version");
  const setup = setups[0];
  const version = versions[0];
  const expectedSuffix = "${{ runner.os }}-${{ runner.arch }}-${{ steps.flutter_version.outputs.version }}";
  const expectedRun = [
    "node <<'NODE'",
    "const fs = require('node:fs');",
    "const version = JSON.parse(fs.readFileSync('apps/frontend/.fvmrc', 'utf8')).flutter;",
    "if (!/^\\d+\\.\\d+\\.\\d+$/.test(version)) throw new Error('Flutter must have an exact stable SDK version');",
    "fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\\n`);",
    "NODE",
  ].join("\n");
  if (setups.length !== 1 || versions.length !== 1 || steps.indexOf(version) >= steps.indexOf(setup) ||
      setup.uses !== "subosito/flutter-action@1a449444c387b1966244ae4d4f8c696479add0b2" ||
      setup.if !== undefined || setup["continue-on-error"] !== undefined ||
      version.if !== undefined || version["continue-on-error"] !== undefined ||
      typeof version.run !== "string" || version.run.trim() !== expectedRun || version["working-directory"] !== undefined ||
      setup.with?.channel !== "stable" || setup.with?.["flutter-version-file"] !== "apps/frontend/.fvmrc" ||
      setup.with?.["flutter-version"] !== undefined || setup.with?.cache !== true || setup.with?.["pub-cache"] !== true ||
      setup.with?.["cache-key"] !== `flutter-sdk-${expectedSuffix}` ||
      setup.with?.["pub-cache-key"] !== `flutter-pub-${expectedSuffix}-\${{ hashFiles('apps/frontend/**/pubspec.lock') }}` ||
      setup.with?.["cache-path"] !== undefined || setup.with?.["pub-cache-path"] !== undefined) {
    return ["Flutter cache must use the pinned stable SDK, exact resolved version and OS/architecture; only pub cache includes all frontend lockfiles"];
  }
  return [];
};
violations.push(...flutterCacheViolations(workflow));

const requireScopedFlutterAppTests = (source, sourcePath) => {
  if (!/^\s*flutter test app\/test\s*$/mu.test(source)) {
    violations.push(
      `${sourcePath}: ordinary Flutter app tests must target app/test`,
    );
  }
  if (/^\s*flutter test app\s*$/mu.test(source)) {
    violations.push(
      `${sourcePath}: ordinary Flutter app tests must not discover app/test_driver or app/integration_test`,
    );
  }
};

requireScopedFlutterAppTests(workflow, workflowPath);
requireScopedFlutterAppTests(productionWorkflow, productionWorkflowPath);

const requiredFragments = [
  "permissions:\n  contents: read",
  "concurrency:",
  "cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'push' || github.event_name == 'merge_group' }}",
  "DATABASE_URL: postgresql://social_monitor_ci:",
  "static_quality:",
  "security_contracts:",
  "backend_unit:",
  "backend_e2e:",
  "postgres_rls:",
  "reader_summary_weekly_review_manifest_postgres18:",
  "production_runtime:",
  "frontend:",
  "npx eslint .",
  "npx tsc --noEmit",
  "node --test scripts/ci/*.test.mjs",
  "npm run check:architecture",
  "npm run check:user-auth-boundary",
  "npm run check:tenant-rls-postgres",
  "npm run check:reader-summary-daily-execution-cursor-postgres18",
  "npm run check:reader-summary-weekly-review-manifest-postgres18",
  "npm run check:container",
  "npm run check:runtime-compose",
  "npm run check:subscription-runtime-auth-pool-e2e",
  "npm run check:production-deploy-lifecycle",
  "npm run test:e2e",
  "flutter test app/test",
];

for (const fragment of requiredFragments) {
  if (!workflow.includes(fragment)) {
    violations.push(
      `${workflowPath}: missing required review gate "${fragment}"`,
    );
  }
}

for (const jobId of [
  "static_quality",
  "security_contracts",
  "backend_unit",
  "backend_e2e",
  "postgres_rls",
  "reader_summary_weekly_review_manifest_postgres18",
  "production_runtime",
  "frontend",
]) {
  const job = findJob(workflow, jobId);
  if (job === undefined || !/^\s{4}timeout-minutes: \d+$/m.test(job)) {
    violations.push(`${workflowPath}: ${jobId} must define timeout-minutes`);
  }
}

const weeklyReviewManifestJob = findJob(
  workflow,
  "reader_summary_weekly_review_manifest_postgres18",
);
for (const fragment of [
  "image: postgres:18.4-alpine",
  "POSTGRES_USER: social_monitor_weekly_review_manifest_ci_admin",
  "POSTGRES_PASSWORD: social_monitor_local_password",
  "POSTGRES_DB: social_monitor_weekly_review_manifest_ci_admin",
  "npm ci",
  "npm run prisma:generate",
  "DATABASE_URL: postgresql://social_monitor_weekly_review_manifest_ci_admin:social_monitor_local_password@127.0.0.1:5432/social_monitor_weekly_review_manifest_ci_admin",
  "READER_SUMMARY_PUBLICATION_TEST_ADMIN_DATABASE_URL: postgresql://social_monitor_weekly_review_manifest_ci_admin:social_monitor_local_password@127.0.0.1:5432/social_monitor_weekly_review_manifest_ci_admin",
  "npm run check:reader-summary-weekly-review-manifest-postgres18",
  "npm run check:reader-summary-daily-execution-cursor-postgres18",
]) {
  if (weeklyReviewManifestJob === undefined || !weeklyReviewManifestJob.includes(fragment)) {
    violations.push(
      `${workflowPath}: weekly review manifest PostgreSQL 18 job missing "${fragment}"`,
    );
  }
}

const readerSummaryPublicationJob = findJob(
  productionWorkflow,
  "verify_reader_summary_publication",
);
if (
  readerSummaryPublicationJob === undefined ||
  !readerSummaryPublicationJob.includes(
    "npm run check:reader-summary-weekly-review-manifest-postgres18",
  )
) {
  violations.push(
    `${productionWorkflowPath}: verify_reader_summary_publication must run the weekly review manifest PostgreSQL 18 contract`,
  );
}

if (
  !productionWorkflow.includes(
    "npm run check:subscription-runtime-auth-pool-e2e",
  )
) {
  violations.push(
    `${productionWorkflowPath}: production deploy must run the sandbox subscription-runtime auth-pool e2e`,
  );
}

for (const match of workflow.matchAll(/^\s*uses:\s+([^@\s]+)@([^\s]+)$/gm)) {
  const action = match[1];
  const revision = match[2];
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    violations.push(
      `${workflowPath}: ${action} must be pinned to a full 40-character commit SHA`,
    );
  }
}

if (/^\s+[a-z-]+:\s+write\s*$/m.test(workflow)) {
  violations.push(
    `${workflowPath}: review workflow must not grant write permissions`,
  );
}

for (const prohibited of [
  "check:agent-quality-rules",
  "agent-runtime",
  "task-assignment",
  "terminal-runtime",
]) {
  if (workflow.includes(prohibited)) {
    violations.push(
      `${workflowPath}: prohibited real-project agent/runtime check "${prohibited}"`,
    );
  }
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}

console.log("Pull request workflow contract OK");
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) runReviewCi();
