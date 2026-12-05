import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inputs, options, localSocket, inspectArchive, transition, image, complete, resource, cleanupOwned, workerHelpers, run } from './image-schema-compatibility.mts';
import { artifacts, hash, canonical, history } from './candidate-runtime-contract.mts';

const source = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const root = await mkdtemp(path.join(tmpdir(), 'TEST-image-schema-contract-'));
after(() => rm(root, { recursive: true, force: true }));
const suffix = ['20261130130000_scan_attempt_failure_metadata', '20261204110000_scan_attempt_legacy_metadata_compatibility',
  '20261204120000_reader_preliminary_publications', '20261204121000_reader_preliminary_publication_commands'];
// Use the existing real OCI/tar fixture builder and production archive parser, without Docker.
const generated = spawnSync('python3', ['-I', '-B', '-c', `import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import test_support as s
result={}
for index,label in enumerate(('old','target')):
    folder=Path(sys.argv[2])/label
    folder.mkdir(mode=0o700)
    s.SHA=('a' if index==0 else 'c')*40
    s.RUN=str(123+index)
    names=[s.MIGRATION]+(json.loads(sys.argv[3]) if index else [])
    layer=s.layer([('app/prisma/migrations/'+name+'/migration.sql',b'SELECT 1;') for name in names])
    (archive,image,digest),_=s.layered_archive(folder,[layer],modern=True)
    result[label]={'sha':s.SHA,'ci_run_id':s.RUN,'image_id':image,'archive_sha256':digest,'archive':str(archive)}
print(json.dumps(result))`, path.join(source, 'ops/release/hetzner'), root, JSON.stringify(suffix)],
{ encoding: 'utf8', timeout: 10_000, maxBuffer: 65_536 });
assert.ifError(generated.error); assert.equal(generated.status, 0, generated.stderr);
const bindings = JSON.parse(generated.stdout);
const old = await inspectArchive(source, bindings.old.archive, bindings.old);
const target = await inspectArchive(source, bindings.target.archive, bindings.target);
const targetBytes = JSON.stringify(target);
await writeFile(path.join(root, 'target/manifest.json'), targetBytes, { mode: 0o600 });
const binding = { sha: target.sha, ci_run_id: target.ci_run_id, image_id: target.image_id,
  archive_sha256: target.archive_sha256, manifest_sha256: hash(targetBytes) };
const testSourceSha = 'd'.repeat(40);
const payload = () => ({ old: bindings.old, target: { ...binding, directory: path.join(root, 'target') }, test_source_sha: testSourceSha });
const clone = (v) => globalThis.structuredClone(v);

test('actual archive graphs and complete migration histories bind both immutable inputs', async () => {
  assert.deepEqual(inputs(payload()), payload()); transition(old, target);
  assert.deepEqual(await artifacts(path.join(root, 'target'), binding), target);
  const rows = target.migrations.map(r => ({ ...r, finished_at: '2026-12-04T10:00:00Z', rolled_back_at: null }));
  assert.equal(history(rows, target), hash(canonical(target.migrations)));
  for (const broken of [rows.slice(1), [...rows, rows[0]], [{ ...rows[0], finished_at: null }, ...rows.slice(1)],
    [{ ...rows[0], rolled_back_at: '2026-12-04T10:00:01Z' }, ...rows.slice(1)]]) assert.throws(() => history(broken, target));
  for (const mutate of [v => v.migrations[0].checksum = '0'.repeat(64), v => v.migrations.pop(),
    v => v.migrations.splice(2, 1), v => v.migrations.push({ name: '20261205120000_extra', checksum: '0'.repeat(64) })]) {
    const changed = clone(target); mutate(changed); assert.throws(() => transition(old, changed));
  }
  assert.throws(() => transition(old, old));
});

test('missing, replaced, aliased and wrong-identity archive bytes never qualify', async () => {
  await assert.rejects(inspectArchive(source, path.join(root, 'missing.tar'), bindings.old));
  await assert.rejects(inspectArchive(source, bindings.old.archive, { ...bindings.old, image_id: binding.image_id }), /archive-validation/);
  await assert.rejects(inspectArchive(source, bindings.old.archive, { ...bindings.old, sha: binding.sha }), /archive-validation/);
  const alias = path.join(root, 'old-alias.tar'); await symlink(bindings.old.archive, alias);
  await assert.rejects(inspectArchive(source, alias, bindings.old), /noncanonical-file/);
  const original = await readFile(bindings.old.archive);
  await writeFile(bindings.old.archive, original.subarray(0, original.length - 1));
  await assert.rejects(inspectArchive(source, bindings.old.archive, bindings.old), /archive-binding/);
  await writeFile(bindings.old.archive, original);
});

test('explicit ordinary local Docker sockets and complete input arguments are required', () => {
  const args = ['--inputs', '/test/inputs.json', '--source', '/test/source',
    '--test-directory', '/tmp/TEST-image-schema-case', '--docker-host', 'unix:///run/docker.sock'];
  assert.equal(options(args)['docker-host'], 'unix:///run/docker.sock');
  assert.equal(localSocket('unix:///run/docker.sock'), '/run/docker.sock');
  assert.equal(localSocket('unix:///run/user/1000/docker.sock'), '/run/user/1000/docker.sock');
  for (const bad of ['', 'tcp://127.0.0.1:2375', 'ssh://host', 'unix://relative/docker.sock',
    'unix:///run/../run/docker.sock', 'unix:///run/docker.sock\n']) assert.throws(() => localSocket(bad));
  for (const bad of [args.slice(0, -2), [...args, '--docker-host', 'unix:///run/docker.sock'], [...args, '--unknown', 'x']])
    assert.throws(() => options(bad));
  for (const mutate of [v => v.old.sha += '\n', v => v.target.image_id += '\n',
    v => v.old.archive = 'relative.tar', v => v.old.rebuild = true, v => delete v.target.manifest_sha256,
    v => delete v.test_source_sha, v => v.test_source_sha += '\n']) {
    const changed = clone(payload()); mutate(changed); assert.throws(() => inputs(changed));
  }
});

test('output inside the distinct reviewed TEST checkout is refused before Docker access', async () => {
  const insideTestSource = await mkdtemp(path.join(source, 'TEST-image-schema-inside-source-'));
  const inputFile = path.join(root, 'containment-inputs.json');
  await writeFile(inputFile, JSON.stringify(payload()), { mode: 0o600 });
  try {
    await assert.rejects(run({ source: path.join(root, 'target'), inputs: inputFile,
      'test-directory': insideTestSource, 'docker-host': 'unix:///run/docker.sock' }), /fresh-test-directory/);
  } finally { await rm(insideTestSource, { recursive: true, force: true }); }
});

const imageRow = (m) => ({ Id: m.image_id, Os: 'linux', Architecture: 'amd64', Descriptor: m.image_graph.descriptor,
  RootFS: { Type: 'layers', Layers: m.image_graph.diff_ids }, Config: { Labels: {
    'org.opencontainers.image.revision': m.sha, 'social-monitor.ci-run-id': m.ci_run_id }, Volumes: {} } });
test('image identity is the verified graph and labels, not a tag or rebuilt source', () => {
  assert.equal(image([imageRow(old)], old).Id, old.image_id);
  for (const mutate of [v => v.Id = target.image_id, v => v.Config.Labels['social-monitor.ci-run-id'] = target.ci_run_id,
    v => v.RootFS.Layers = target.image_graph.diff_ids, v => v.Descriptor = target.image_graph.descriptor,
    v => v.Config.Volumes = { '/app/dist': {} }, v => v.Architecture = 'arm64']) {
    const changed = clone(imageRow(old)); mutate(changed); assert.throws(() => image([changed], old));
  }
});

const nonce = '1'.repeat(24), containerId = '2'.repeat(64), networkId = '3'.repeat(64);
const network = { role: 'network', kind: 'network', name: 'TEST-network', id: networkId, image: null, reference: null, pending: false };
const writer = { role: 'full', kind: 'container', name: 'TEST-old-writer', id: containerId,
  image: old.image_id, reference: old.image_id, pending: false, cleaned: false };
const ownedRow = () => ({ Id: containerId, Name: '/TEST-old-writer', Image: old.image_id,
  Config: { Image: old.image_id, Labels: { 'io.social-monitor.ci-runtime': nonce, 'io.social-monitor.ci-runtime.role': 'full',
    'org.opencontainers.image.revision': binding.sha, 'social-monitor.ci-run-id': binding.ci_run_id } },
  HostConfig: { Privileged: false, PublishAllPorts: false, PortBindings: {}, Binds: [], CapAdd: [], Devices: [],
    PidMode: '', IpcMode: 'private', NetworkMode: network.name },
  NetworkSettings: { Ports: {}, Networks: { [network.name]: { NetworkID: networkId } } }, Mounts: [] });
const inspect = (v, r = writer) => resource(v, r, nonce, binding, network, undefined, root);
test('native ownership check rejects foreign resources, privileges, networks and mounted replacement code', () => {
  assert.equal(inspect(ownedRow()).Id, containerId);
  for (const mutate of [v => v.Config.Labels['io.social-monitor.ci-runtime'] = 'foreign',
    v => v.Image = target.image_id, v => v.HostConfig.Privileged = true, v => v.HostConfig.NetworkMode = 'host',
    v => v.NetworkSettings.Networks[network.name].NetworkID = '4'.repeat(64),
    v => v.Mounts.push({ Type: 'bind', Source: '/current/dist', Destination: '/app/dist', RW: false })]) {
    const changed = ownedRow(); mutate(changed); assert.throws(() => inspect(changed));
  }
});

test('cleanup refuses foreign deletion and incomplete removal; verified absence is necessary', () => {
  let removed = 0, absent = false; const r = clone(writer);
  const foreign = ownedRow(); foreign.Config.Labels['io.social-monitor.ci-runtime'] = 'foreign';
  assert.deepEqual(cleanupOwned([r], () => absent, () => inspect(foreign), () => removed++), [r.name]);
  assert.equal(removed, 0); assert.equal(r.cleaned, false);
  assert.deepEqual(cleanupOwned([r], () => absent, () => inspect(ownedRow()), () => removed++), [r.name]);
  assert.equal(r.cleaned, false);
  assert.deepEqual(cleanupOwned([r], () => absent, () => inspect(ownedRow()), () => { removed++; absent = true; }), []);
  assert.equal(r.cleaned, true);
  assert.deepEqual(cleanupOwned([clone(writer)], () => { throw Error('unobservable'); }, () => {}, () => removed++), [r.name]);
  assert.equal(removed, 2);
});

const testCode = () => ({ source_sha: testSourceSha, runner_sha256: hash('reviewed R runner'),
  files: Object.fromEntries(workerHelpers.map(name => [name, hash('reviewed R ' + name)])) });
const evidence = () => ({ schema: 'social-monitor-image-schema-TEST-v2',
  old: { sha: old.sha, ci_run_id: old.ci_run_id, image_id: old.image_id, archive_sha256: old.archive_sha256 }, target: binding,
  daemon_id: 'TEST-image-daemon',
  history_before: hash(canonical(old.migrations)), history_after: hash(canonical(target.migrations)),
  postgres_system_identifier: '1234567890123456789', postgres_major: 18,
  cases: ['old-api', 'retained-old-writer', 'metadata-transitions', 'writer-contention', 'scoped-roles', 'new-api-and-old-image-rollback',
    'paused-worker-bootstrap-and-drain'],
  api_containers: ['4'.repeat(64), '5'.repeat(64), '6'.repeat(64)], retained_backend_pid: 123,
  test_code: testCode(), worker: { schema: 'social-monitor-image-worker-TEST-v1',
    test_code: { source_sha: testSourceSha, files: testCode().files }, scope: 'paused-bootstrap-and-drain', outcome: 'observed',
    workers: ['old', 'new', 'rollback'].map((stage, index) => ({ stage, container_id: String(7 + index).repeat(64),
      image_id: index === 1 ? target.image_id : old.image_id, started_at_sha256: hash('observed start ' + index),
      observed_pool_max: 2, sessions_absent_after_exit: true, empty_work: true, bootstrap: true, preliminary_empty_cleanup: index === 1,
      drain_marker: { marker: 'social-monitor-worker-modules-drained-v1', signal: 'SIGTERM', pid: 1, completed_at_ms: 1796380000000 + index } })) },
  contention_observed: true, cleanup_verified: true, outcome: 'passed' });
test('bounded TEST receipt rejects missing scenarios, fake restarts, unobserved contention and failed cleanup', () => {
  assert.deepEqual(complete(evidence(), old, target, binding, testSourceSha), evidence());
  for (const mutate of [v => v.cases.pop(), v => v.outcome = 'incomplete', v => v.cleanup_verified = false,
    v => v.contention_observed = false, v => v.retained_backend_pid = 0, v => v.history_after = v.history_before, v => v.daemon_id = '',
    v => v.postgres_system_identifier = '7688442011877063482', v => v.postgres_system_identifier = 123,
    v => v.api_containers[2] = v.api_containers[0], v => v.api_containers[0] += '\n', v => v.target = { ...binding, image_id: old.image_id },
    v => v.production_qualified = true, v => v.test_code.source_sha = binding.sha,
    v => delete v.test_code.files['worker_host.py'], v => delete v.worker, v => v.worker.outcome = 'incomplete',
    v => v.worker.test_code.source_sha = binding.sha, v => v.worker.workers[1].image_id = old.image_id,
    v => v.worker.workers[1].observed_pool_max = 3, v => v.worker.workers[1].sessions_absent_after_exit = false,
    v => { delete v.worker.workers[1].sessions_absent_after_exit; v.worker.workers[1].pool_closed = true; },
    v => v.worker.workers[1].empty_work = false, v => v.worker.workers[1].preliminary_empty_cleanup = false,
    v => delete v.worker.workers[1].drain_marker, v => v.worker.workers[1].drain_marker.pid = 2,
    v => v.worker.workers[2].container_id = v.worker.workers[0].container_id]) {
    const changed = evidence(); mutate(changed); assert.throws(() => complete(changed, old, target, binding, testSourceSha));
  }
});

test('local old-image receipt remains explicitly distinct from CI evidence', () => {
  const base = clone(old); delete base.ci_run_id;
  const local = { ...base, provenance: 'hetzner-local', source_tree: 'e'.repeat(40) };
  const receipt = evidence();
  receipt.schema = 'social-monitor-image-schema-TEST-local-v1';
  receipt.old = { sha: local.sha, source_tree: local.source_tree, provenance: local.provenance,
    image_id: local.image_id, archive_sha256: local.archive_sha256 };
  assert.deepEqual(complete(receipt, local, target, binding, testSourceSha), receipt);
  for (const mutate of [v => { v.schema = 'social-monitor-image-schema-TEST-v2'; },
    v => { v.old.ci_run_id = '123'; }, v => { v.old.source_tree = 'f'.repeat(40); },
    v => { v.worker.workers[2].image_id = target.image_id; }]) {
    const changed = clone(receipt); mutate(changed);
    assert.throws(() => complete(changed, local, target, binding, testSourceSha));
  }
});

test('portable in-image probe parses, and CLI failures emit no qualification receipt', () => {
  const checked = spawnSync(process.execPath, ['--check', path.join(source, 'scripts/ci/image-schema-compatibility-probe.mjs')], { encoding: 'utf8' });
  assert.ifError(checked.error); assert.equal(checked.status, 0, checked.stderr);
  const refused = spawnSync(process.execPath, [path.join(source, 'scripts/ci/image-schema-compatibility.mts')], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(refused.error); assert.equal(refused.status, 1); assert.equal(refused.stdout, '');
  assert.equal(refused.stderr, 'image-schema-TEST: arguments\n');
});
