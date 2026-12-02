// Rebuild from pinned public source, retained overlay and one patched dependency.
// This verifies source/compiled/packed identities; it does not launch a worker.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const commit = "e10bb6724e6313e4032f25b1a070019a80850c26";
const tree = "4b0e584bc48abe5e244b658f8bde843bd0dfa97b";
const version = "0.1.0-main.40-sm-mimo.13";
const sourceSha = "5beb17912f66e9042258ad2fa903c9888c597061637782717194fc3e1877025c";
const sourceManifestSha = "914f294b7ec57f35f531f1c5dbd81e45137b5905cb907070197269861650e479";
const overlaySha = "9024cfb46013b6ee8d557d4bfb139e8328e637b5e71d169031f60ea2425b075c";
const overlayInventory = "c40c70c4e8cd56c0e28102a3778e95fcfdf1039c8f4f06ebfbaa3babb826559a";
const compiledDistSha = "db389fdc39ee1156e358ff65305f7fc1a26d292a60f07e84b96dc280f77beba3";
const workerEntrypointSha = "bc60f8ac04f188ddab18e16e17990a9e7406790d0a019a658727e43682f2acae";
const zodInput = Object.freeze({
  version: "4.6.7",
  archive: "zod-4.6.7.tgz",
  registryTarball: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz",
  integrity: "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==",
  packageTreeSha256: "2448693342bd42ca59a12b7589106bd432189efc92e6b7e8195be96b9c28a113",
});
const account = "@vioxen/agent-account-observability";
const vendor = join(root, "vendor");
const archive = join(vendor, `vioxen-subscription-runtime-${version}.tgz`);
const provenance = JSON.parse(await readFile(join(vendor, `vioxen-subscription-runtime-${version}.provenance.json`), "utf8"));
assert.equal(provenance.sourceRepository, "https://github.com/777genius/ar");
assert.equal(provenance.sourceCommit, commit); assert.equal(provenance.sourceTree, tree);
assert.equal(provenance.vendorVersion, version);
assert.equal(provenance.compiledDistSha256, compiledDistSha);
assert.equal(provenance.workerEntrypointSha256, workerEntrypointSha);
assert.match(provenance.archiveSha256, /^[0-9a-f]{64}$/u);
assert.equal(process.version, "v26.11.1", "Reproducibility uses the qualified Node toolchain");
const buildArchive = process.argv.includes("--build-archive");
const scratch = await mkdtemp(join(tmpdir(), "TEST-social-monitor-public-mimo-rebuild-"));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

try {
  const sourceTar = join(vendor, "vioxen-subscription-runtime-ar-e10bb672.source.tar.gz");
  const sourceManifestPath = join(vendor, "vioxen-subscription-runtime-ar-e10bb672.source-manifest.json");
  assert.equal(sha(await readFile(sourceTar)), sourceSha);
  assert.equal(sha(await readFile(sourceManifestPath)), sourceManifestSha);
  const spec = JSON.parse(await readFile(sourceManifestPath, "utf8"));
  assert.equal(spec.sourceRepository, provenance.sourceRepository);
  assert.equal(spec.sourceCommit, commit); assert.equal(spec.sourceTree, tree);
  assert.equal(spec.archiveSha256, sourceSha);
  const source = join(scratch, "source"), overlay = join(scratch, "overlay"), stage = join(scratch, "stage"), output = join(scratch, "packed");
  const replacement = join(scratch, "replacement");
  for (const path of [source, overlay, stage, output, replacement]) await mkdir(path);
  await extract(sourceTar, source, true);
  assert.deepEqual(await inventory(source), spec.files);
  // The immutable source tar owns modes; the source manifest owns file bytes.
  assert.equal(run("python3", ["-I", "-B", join(root, "scripts/lib/mimo_source_tar_modes.py"),
    sourceTar, sourceManifestPath, source, sourceSha, sourceManifestSha]).trim(),
  `SOURCE_MODES_VERIFIED files=${Object.keys(spec.files).length}`);
  assert.equal(sha(await readFile(join(source, "package-lock.json"))), spec.lockSha256);
  const oldArchive = join(vendor, "vioxen-subscription-runtime-0.1.0-main.40-sm-mimo.8.tgz");
  assert.equal(sha(await readFile(oldArchive)), overlaySha);
  await extract(oldArchive, overlay);
  const oldPackage = join(overlay, "package");
  assert.equal(digest(await inventory(oldPackage)), overlayInventory);
  const oldManifest = JSON.parse(await readFile(join(oldPackage, "package.json"), "utf8"));
  const replacementArchive = join(vendor, zodInput.archive);
  const replacementBytes = await readFile(replacementArchive);
  assert.equal(`sha512-${createHash("sha512").update(replacementBytes).digest("base64")}`, zodInput.integrity);
  const refreshed = { zod: { ...zodInput, archiveSha256: sha(replacementBytes) } };
  assert.deepEqual(provenance.refreshedDependencyInputs, refreshed);
  await extract(replacementArchive, replacement);
  const zodPackage = join(replacement, "package");
  const zodManifest = JSON.parse(await readFile(join(zodPackage, "package.json"), "utf8"));
  assert.equal(zodManifest.name, "zod"); assert.equal(zodManifest.version, zodInput.version);
  assert.equal(digest(await inventory(zodPackage)), zodInput.packageTreeSha256);
  const env = await buildEnvironment(scratch);
  assert.equal(run("npm", ["--version"], source, env).trim(), provenance.buildRecipe.npm,
    "Reproducibility uses the recorded npm toolchain");
  run("npm", ["ci", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"], source, env);
  const lock = JSON.parse(await readFile(join(source, "package-lock.json"), "utf8"));
  for (const name of ["typescript", "vitest"]) {
    assert.equal(JSON.parse(await readFile(join(source, "node_modules", name, "package.json"), "utf8")).version,
      lock.packages[`node_modules/${name}`].version);
  }
  run("npm", ["run", "build"], source, env);
  for (const [name, pin] of Object.entries(spec.files)) assert.equal(sha(await readFile(join(source, name))), pin);
  for (const name of ["dist", "README.md", "LICENSE"]) await cp(join(source, name), join(stage, name), { recursive: true });
  const metadata = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  metadata.version = version; delete metadata.workspaces; delete metadata.scripts;
  metadata.dependencies = { ...oldManifest.dependencies };
  assert.deepEqual(new Set(Object.keys(metadata.dependencies)), new Set(metadata.bundledDependencies));
  const retained = {};
  for (const name of metadata.bundledDependencies) {
    const target = join(stage, "node_modules", name); await mkdir(dirname(target), { recursive: true });
    if (name === account) {
      await mkdir(target);
      await cp(join(source, "packages/agent-account-observability/dist"), join(target, "dist"), { recursive: true });
      await cp(join(source, "packages/agent-account-observability/package.json"), join(target, "package.json"));
    } else if (name === "zod") {
      await cp(zodPackage, target, { recursive: true });
      assert.equal(digest(await inventory(target)), zodInput.packageTreeSha256);
    } else {
      const original = await inventory(join(oldPackage, "node_modules", name));
      await cp(join(oldPackage, "node_modules", name), target, { recursive: true });
      assert.deepEqual(await inventory(target), original); retained[name] = digest(original);
    }
    metadata.dependencies[name] = JSON.parse(await readFile(join(target, "package.json"), "utf8")).version;
  }
  assert.deepEqual(retained, provenance.retainedDependencyTreeHashes);
  metadata.socialMonitorSource = { repository: spec.sourceRepository, commit, tree,
    upstreamLockSha256: spec.lockSha256, dependencyOverlayArchiveSha256: overlaySha,
    retainedExternalDependencyTreeHashes: retained, refreshedExternalDependencyInputs: refreshed,
    accountObservabilityCompiledFromSamePublicSource: true };
  await writeFile(join(stage, "package.json"), `${JSON.stringify(metadata, null, 2)}\n`);
  assert.equal(sha(await readFile(join(stage, "package.json"))), provenance.manifestSha256);
  assert.equal(digest(await inventory(join(stage, "dist"))), compiledDistSha);
  assert.equal(sha(await readFile(join(stage, "dist/worker-codex/index.js"))), workerEntrypointSha);
  assert.equal(digest(await inventory(join(stage, "node_modules", account))), provenance.freshAccountObservabilitySha256);
  assert.equal(digest(await inventory(stage)), provenance.installedDistributionSha256);
  const packed = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", output], stage, env));
  assert.equal(packed.length, 1);
  const rebuilt = join(output, `vioxen-subscription-runtime-${version}.tgz`);
  assert.equal(sha(await readFile(rebuilt)), provenance.archiveSha256, "Public MiMo archive is not reproducible");
  if (buildArchive) await cp(rebuilt, archive);
  else assert.equal(sha(await readFile(archive)), provenance.archiveSha256);
  process.stdout.write(`MiMo runtime ${version} rebuilt from public ar ${commit}\n`);
} finally { await rm(scratch, { recursive: true, force: true }); }

async function inventory(base) {
  const files = {};
  async function walk(path, prefix = "") {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name === ".bin") continue;
      const name = prefix + entry.name, full = join(path, entry.name);
      assert.ok(!entry.isSymbolicLink(), "Source/package tree symlink is not admitted");
      if (entry.isDirectory()) await walk(full, name + "/");
      else { assert.ok(entry.isFile()); files[name] = sha(await readFile(full)); }
    }
  }
  await walk(base); return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
function digest(files) { return sha(Buffer.from(Object.entries(files).map(([name, pin]) => `${name}\0${pin}\n`).join(""))); }
async function extract(path, destination, preserveModes = false) {
  const names = run("tar", ["-tzf", path]).trim().split("\n");
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.ok(name && !name.startsWith("/") && !name.split("/").includes(".."));
  run("tar", ["-xzf", path, "-C", destination, ...(preserveModes ? ["-p"] : [])]);
}
async function buildEnvironment(path) {
  const home = join(path, "home"), cache = join(path, "cache"), tmp = join(path, "tmp");
  for (const directory of [home, cache, tmp]) await mkdir(directory);
  const user = join(home, "user.npmrc"), global = join(home, "global.npmrc");
  await writeFile(user, ""); await writeFile(global, "");
  // Keep the caller's network transport while isolating registry/config/auth inputs.
  const proxyNames = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NPM_CONFIG_PROXY",
    "NPM_CONFIG_HTTPS_PROXY", "NPM_CONFIG_NOPROXY", "npm_config_proxy",
    "npm_config_https_proxy", "npm_config_noproxy"];
  const proxy = Object.fromEntries(proxyNames.filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]));
  // Snapshot an explicitly configured network CA; TLS verification stays enabled.
  if (process.env.NODE_EXTRA_CA_CERTS) {
    assert.ok((await lstat(process.env.NODE_EXTRA_CA_CERTS)).isFile(), "Network CA must be a regular file");
    const networkCa = join(path, "network-ca.pem");
    await writeFile(networkCa, await readFile(process.env.NODE_EXTRA_CA_CERTS));
    proxy.NODE_EXTRA_CA_CERTS = networkCa;
  }
  return { ...proxy, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: tmp,
    NPM_CONFIG_CACHE: cache, NPM_CONFIG_USERCONFIG: user, NPM_CONFIG_GLOBALCONFIG: global,
    LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
}
function run(command, args, cwd = root, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  assert.equal(result.status, 0, [result.stderr, result.stdout].filter(Boolean).join("\n")); return result.stdout;
}
