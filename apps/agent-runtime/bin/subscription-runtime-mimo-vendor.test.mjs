import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

const version = "0.1.0-main.40-sm-mimo.13";
const archivePath = `vendor/vioxen-subscription-runtime-${version}.tgz`;

test("the MiMo dependency refresh preserves all bytes and modes outside its manifest and Zod", async () => {
  const previousVersion = "0.1.0-main.40-sm-mimo.12";
  const previousPath = `vendor/vioxen-subscription-runtime-${previousVersion}`;
  const currentPath = `vendor/vioxen-subscription-runtime-${version}`;
  const [previousArchive, archive, previous, provenance, zodArchive] = await Promise.all([
    readFile(`${previousPath}.tgz`), readFile(archivePath),
    readFile(`${previousPath}.provenance.json`, "utf8").then(JSON.parse),
    readFile(`${currentPath}.provenance.json`, "utf8").then(JSON.parse),
    readFile("vendor/zod-4.6.7.tgz"),
  ]);
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  assert.equal(sha(previousArchive), "944852a3120bd8f36210f1c906b7a5d0f14dd67232907bd7749c079e5b84a1a7");
  assert.equal(sha(archive), provenance.archiveSha256);
  assert.equal(archive.length, provenance.archiveBytes);
  assert.equal(integrity(archive), provenance.integrity);
  const replacement = {
    version: "4.6.7", archive: "zod-4.6.7.tgz",
    registryTarball: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz",
    integrity: "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==",
    packageTreeSha256: "2448693342bd42ca59a12b7589106bd432189efc92e6b7e8195be96b9c28a113",
    archiveSha256: "84efd155bed93270286e793fc951be270b536cbd5b0eeb111f0fa3967201d698",
  };
  assert.equal(integrity(zodArchive), replacement.integrity);
  assert.equal(sha(zodArchive), replacement.archiveSha256);
  assert.deepEqual(provenance.refreshedDependencyInputs, { zod: replacement });
  const retained = { ...previous.retainedDependencyTreeHashes };
  delete retained.zod;
  assert.deepEqual(provenance.retainedDependencyTreeHashes, retained);
  for (const field of ["sourceRepository", "sourceCommit", "sourceTree", "upstreamLockSha256",
    "sourceArchive", "sourceArchiveSha256", "sourceManifest", "sourceManifestSha256",
    "compiledDistSha256", "workerEntrypointSha256", "freshAccountObservabilitySha256",
    "publicReview", "publicRequiredCI"]) assert.equal(provenance[field], previous[field], field);
  assert.equal(provenance.buildRecipe.node, "26.11.1");
  assert.match(provenance.buildRecipe.npm, /^\d+\.\d+\.\d+$/u);
  assert.deepEqual(provenance.runtimeDependencies, { ...previous.runtimeDependencies, zod: "4.6.7" });
  const inspected = spawnSync("python3", ["-I", "-B", "-c", String.raw`
import hashlib, json, pathlib, sys, tarfile

def inspect(path):
    files = {}
    with tarfile.open(path, "r:gz") as archive:
        for entry in archive:
            name = entry.name
            parts = pathlib.PurePosixPath(name).parts
            assert entry.isfile() and not entry.issym() and not entry.islnk(), name
            assert parts[0] == "package" and ".." not in parts and not name.startswith("/"), name
            name = "/".join(parts[1:])
            assert name and name not in files, name
            files[name] = (hashlib.sha256(archive.extractfile(entry).read()).hexdigest(), entry.mode)
        manifest = json.load(archive.extractfile("package/package.json"))
    return files, manifest

old, old_manifest = inspect(sys.argv[1])
new, new_manifest = inspect(sys.argv[2])
zod, zod_manifest = inspect(sys.argv[3])
prefix = "node_modules/zod/"
unchanged = lambda files: {name: pin for name, pin in files.items()
    if name != "package.json" and not name.startswith(prefix)}
assert unchanged(old) == unchanged(new), "MiMo refresh changed files outside its manifest and Zod"
bundled = {name[len(prefix):]: pin for name, pin in new.items() if name.startswith(prefix)}
assert bundled == zod, "Bundled Zod differs from the separately pinned input"
assert zod_manifest["name"] == "zod" and zod_manifest["version"] == "4.6.7"
digest = hashlib.sha256("".join(f"{name}\0{pin[0]}\n" for name, pin in sorted(zod.items())).encode()).hexdigest()
assert digest == "2448693342bd42ca59a12b7589106bd432189efc92e6b7e8195be96b9c28a113"
print(json.dumps({"previous": old_manifest, "current": new_manifest, "regularFiles": len(new)}))
`, `${previousPath}.tgz`, archivePath, "vendor/zod-4.6.7.tgz"], { encoding: "utf8" });
  assert.equal(inspected.status, 0, inspected.stderr);
  const manifests = JSON.parse(inspected.stdout);
  assert.equal(manifests.regularFiles, provenance.regularFiles);
  assert.deepEqual(manifests.current, {
    ...manifests.previous, version,
    dependencies: { ...manifests.previous.dependencies, zod: "4.6.7" },
    socialMonitorSource: {
      ...manifests.previous.socialMonitorSource,
      retainedExternalDependencyTreeHashes: retained,
      refreshedExternalDependencyInputs: { zod: replacement },
    },
  });
});

test("the scoped MiMo runtime is pinned and exposes the app-server-goal backend", async () => {
  const [manifest, oldManifest, lock, archive] = await Promise.all([
    readFile("node_modules/@vioxen/subscription-runtime-mimo/package.json", "utf8").then(JSON.parse),
    readFile("node_modules/@vioxen/subscription-runtime/package.json", "utf8").then(JSON.parse),
    readFile("package-lock.json", "utf8").then(JSON.parse),
    readFile(archivePath),
  ]);
  assert.equal(manifest.version, version);
  assert.equal(manifest.dependencies.zod, "4.6.7");
  const bundledZod = lock.packages["node_modules/@vioxen/subscription-runtime-mimo/node_modules/zod"];
  assert.equal(bundledZod.version, "4.6.7");
  assert.equal(bundledZod.inBundle, true);
  assert.equal(oldManifest.version, "0.1.0-main.42-sm.3");
  const oldWorkerContract = await readFile(
    "node_modules/@vioxen/subscription-runtime/dist/worker-codex/file-backend-codex-worker.d.ts", "utf8",
  );
  assert.equal(createHash("sha256").update(oldWorkerContract).digest("hex"),
    "c6dfc3e6650bf10458921314dd914a0b0757a45c20f2a2ac1b86e06dfaee8206");
  assert.equal(lock.packages[""].dependencies["@vioxen/subscription-runtime-mimo"],
    `file:${archivePath}`);
  assert.equal(lock.packages["node_modules/@vioxen/subscription-runtime-mimo"].integrity,
    `sha512-${createHash("sha512").update(archive).digest("base64")}`);

  const { CodexModelBackend } = await import("@vioxen/subscription-runtime-mimo/provider-codex");
  const { FileBackendCodexWorker, createOneShotExecutor } = await import(
    "@vioxen/subscription-runtime-mimo/worker-codex"
  );
  assert.equal(CodexModelBackend.XiaomiMimoTokenPlan, "xiaomi-mimo-token-plan");
  assert.equal(typeof createOneShotExecutor, "function");
  const options = {
    providerInstanceId: "synthetic-mimo-summary",
    stateRootDir: "/tmp/synthetic-mimo-summary",
    workspacePath: "/tmp/synthetic-mimo-summary",
    codexBinaryPath: "/synthetic/not-executed",
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    modelBackend: CodexModelBackend.XiaomiMimoTokenPlan,
    model: "mimo-v2.6-pro",
    sourceEnv: { MIMO_TOKEN_PLAN_API_KEY: "synthetic-test-key" },
    boundedWorkspaceTools: { allowedTools: [], denyProjectInstructions: true },
    outputSchemas: {
      social_monitor_reader_summary_artifact: {
        type: "object", properties: { summary: { type: "string" } },
      },
    },
  };
  assert.throws(() => new FileBackendCodexWorker({
    ...options, executionEngine: "app-server",
  }), /mimo_requires_app_server_goal_engine/u);
  const worker = new FileBackendCodexWorker({
    ...options, executionEngine: "app-server-goal",
  });
  assert.equal(worker.runtime.executionPlan.kind, "no-session");
  assert.equal(worker.runtime.executionPlan.writeback, "never");
  assert.deepEqual(
    worker.agentDriver.outputSchemaRequest("social_monitor_reader_summary_artifact"),
    {
      name: "social_monitor_reader_summary_artifact",
      schema: options.outputSchemas.social_monitor_reader_summary_artifact,
    },
  );
  const engine = worker.agentDriver.engine;
  assert.equal(engine.options.nativeToolSurface, "disabled");
  assert.equal(engine.options.nativeGoalControls, true);
  assert.match(engine.options.executionProfile.developerInstructions, /use get_goal/u);
  assert.match(engine.options.executionProfile.developerInstructions,
    /update_goal\(\{status:"complete"\}\) before your final response/u);
  const config = worker.agentDriver.options.mimoConfigToml;
  assert.match(config, /\[model_providers\.mimo\]/u);
  assert.match(config, /enabled_tools = \[\]/u);
  assert.match(config, /shell_tool = false/u);
  assert.match(config, /env_key = "MIMO_TOKEN_PLAN_API_KEY"/u);
  assert.equal(config.includes(options.sourceEnv.MIMO_TOKEN_PLAN_API_KEY), false);
});
