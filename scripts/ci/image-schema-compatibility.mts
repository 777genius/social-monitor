import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, lstat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { API_PROCESS_IDENTITY, failureReason } from './candidate-runtime.mts';
import { DIGEST, SHA, RUN, ID, PG, REDIS, need, exact, object, array, same, hash, canonical,
  directory, fileHash, jsonFile, artifacts, manifest, history, ready, proof, owned, containerNetwork } from './candidate-runtime-contract.mts';
import type { Binding, Manifest, Resource, Row, Role } from './candidate-runtime-contract.mts';
import type { LocalImageManifest } from './candidate-runtime-contract.mts';
import { inspectLocalArchive, localImage } from './image-local-archive.mts';
import type { LocalArchiveBinding } from './image-local-archive.mts';

const cases = ['old-api', 'retained-old-writer', 'metadata-transitions', 'writer-contention',
  'scoped-roles', 'new-api-and-old-image-rollback', 'paused-worker-bootstrap-and-drain'] as const;
export const workerHelpers = ['test_image_worker_qualification.py', 'image_test_profile.py', 'operator_probe.py',
  'worker_host.py', 'operator_adapter.py', 'operator_config.py', 'contract.py', 'image_local_archive.py', 'archive.py', 'bounds.py'] as const;
const suffix = ['20261130130000_scan_attempt_failure_metadata', '20261204110000_scan_attempt_legacy_metadata_compatibility',
  '20261204120000_reader_preliminary_publications', '20261204121000_reader_preliminary_publication_commands'];
const keys = ['inputs', 'source', 'test-directory', 'docker-host'] as const;
type Options = Record<typeof keys[number], string>;
type Old = (Omit<Binding, 'manifest_sha256'> & { archive: string }) | LocalArchiveBinding;
type OldManifest = Manifest | LocalImageManifest;
interface Inputs { old: Old; target: Binding & { directory: string }; test_source_sha: string }
interface Result { code: number | null; stdout: string; stderr: string }
type Owned = Resource & { cleaned: boolean };
const matches = (pattern: RegExp, value: unknown): value is string =>
  typeof value === 'string' && value.match(pattern)?.[0] === value;
export function options(args: string[]): Options {
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i]?.slice(2), v = args[i + 1];
    need(args[i]?.startsWith('--') && k && keys.includes(k as typeof keys[number])
      && v && !Object.hasOwn(values, k), 'arguments'); values[k] = v;
  }
  need(keys.every(k => values[k]), 'arguments'); return values as Options;
}
export function localSocket(host: string): string {
  need(matches(/^unix:\/\/\/[A-Za-z0-9_./-]+\/docker\.sock$/, host), 'explicit-local-test-daemon');
  const socket = host.slice(7); need(path.normalize(socket) === socket, 'canonical-daemon'); return socket;
}
export function inputs(value: unknown): Inputs {
  const v = exact(value, ['old', 'target', 'test_source_sha']);
  need(matches(SHA, v.test_source_sha), 'test-source-binding');
  const old = object(v.old);
  if (old.provenance === 'hetzner-local') {
    const local = exact(old, ['sha', 'source_tree', 'provenance', 'image_id', 'archive_sha256', 'archive']);
    need(matches(SHA, local.sha) && matches(SHA, local.source_tree) && matches(DIGEST, local.image_id)
      && matches(DIGEST, local.archive_sha256) && typeof local.archive === 'string'
      && path.isAbsolute(local.archive), 'local-input-binding');
  } else {
    const b = exact(old, ['sha', 'ci_run_id', 'image_id', 'archive_sha256', 'archive']);
    need(matches(SHA, b.sha) && matches(RUN, b.ci_run_id) && matches(DIGEST, b.image_id)
      && matches(DIGEST, b.archive_sha256) && typeof b.archive === 'string'
      && path.isAbsolute(b.archive), 'input-binding');
  }
  for (const [side, extra] of [['target', 'directory']] as const) {
    const b = exact(v[side], ['sha', 'ci_run_id', 'image_id', 'archive_sha256', extra,
      ...(side === 'target' ? ['manifest_sha256'] : [])]);
    need(matches(SHA, b.sha) && matches(RUN, b.ci_run_id)
      && ['image_id', 'archive_sha256', ...(side === 'target' ? ['manifest_sha256'] : [])]
        .every(k => matches(DIGEST, b[k]))
      && typeof b[extra] === 'string' && path.isAbsolute(String(b[extra])), 'input-binding');
  }
  return v as unknown as Inputs;
}
export function transition(old: OldManifest, target: Manifest): void {
  need(old.sha !== target.sha && old.image_id !== target.image_id, 'distinct-images-required');
  need(same(target.migrations.slice(0, old.migrations.length), old.migrations)
    && same(target.migrations.slice(old.migrations.length).map(v => v.name), suffix), 'transition-history');
}
export async function inspectArchive(source: string, archive: string, b: Omit<Binding, 'manifest_sha256'>): Promise<Manifest> {
  const bytes = await fileHash(archive, 10_000_000_000); need(bytes.sha256 === b.archive_sha256, 'archive-binding');
  const result = spawnSync('python3', ['-I', '-B', path.join(source, 'ops/release/hetzner/archive.py'),
    archive, b.archive_sha256, b.image_id, b.sha, b.ci_run_id, '/app/prisma/migrations'], {
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C' },
    encoding: 'utf8', timeout: 300_000, maxBuffer: 4_000_000 });
  need(!result.error && result.status === 0, 'archive-validation');
  const observed = exact(JSON.parse(result.stdout), ['migrations', 'image_graph']);
  return manifest({ sha: b.sha, ci_run_id: b.ci_run_id, image_id: b.image_id, archive_sha256: b.archive_sha256,
    archive_bytes: bytes.bytes, ...observed });
}
export function image(value: unknown, m: Manifest): Row {
  const rows = array(value); need(rows.length === 1, 'image-count'); const v = object(rows[0]);
  const c = object(v.Config), labels = object(c.Labels);
  need(v.Id === m.image_id && v.Os === 'linux' && v.Architecture === 'amd64'
    && labels['org.opencontainers.image.revision'] === m.sha && labels['social-monitor.ci-run-id'] === m.ci_run_id
    && object(v.RootFS).Type === 'layers' && same(object(v.RootFS).Layers, m.image_graph.diff_ids) && same(v.Descriptor, m.image_graph.descriptor)
    && Object.keys(object(c.Volumes ?? {})).length === 0, 'image-binding'); return v;
}
export function workerProof(value: unknown, old: OldManifest, target: Manifest, testCode: Row): string[] {
  const v = exact(value, ['schema', 'test_code', 'workers', 'scope', 'outcome']);
  need(v.schema === 'social-monitor-image-worker-TEST-v1' && v.scope === 'paused-bootstrap-and-drain'
    && v.outcome === 'observed' && same(v.test_code, { source_sha: testCode.source_sha, files: testCode.files }), 'worker-proof');
  const workers = array(v.workers); need(workers.length === 3, 'worker-proof');
  const ids = workers.map((row, index) => {
    const w = exact(row, ['stage', 'container_id', 'image_id', 'started_at_sha256', 'observed_pool_max',
      'sessions_absent_after_exit', 'empty_work', 'bootstrap', 'drain_marker', 'preliminary_empty_cleanup']);
    const marker = exact(w.drain_marker, ['marker', 'signal', 'pid', 'completed_at_ms']);
    need(w.stage === ['old', 'new', 'rollback'][index] && matches(ID, w.container_id)
      && w.image_id === (index === 1 ? target.image_id : old.image_id) && matches(DIGEST, w.started_at_sha256)
      && (w.observed_pool_max === 1 || w.observed_pool_max === 2) && w.sessions_absent_after_exit === true
      && w.empty_work === true && w.bootstrap === true && w.preliminary_empty_cleanup === (index === 1)
      && marker.marker === 'social-monitor-worker-modules-drained-v1' && marker.signal === 'SIGTERM'
      && marker.pid === 1 && Number.isSafeInteger(marker.completed_at_ms) && Number(marker.completed_at_ms) > 0, 'worker-proof');
    return w.container_id;
  });
  need(new Set(ids).size === 3, 'worker-proof'); return ids;
}
function oldReceipt(old: OldManifest): Row {
  return 'provenance' in old
    ? { sha: old.sha, source_tree: old.source_tree, provenance: old.provenance,
      image_id: old.image_id, archive_sha256: old.archive_sha256 }
    : { sha: old.sha, ci_run_id: old.ci_run_id, image_id: old.image_id, archive_sha256: old.archive_sha256 };
}
export function complete(value: unknown, old: OldManifest, target: Manifest, binding: Binding, testSourceSha: string): Row {
  const v = exact(value, ['schema', 'old', 'target', 'daemon_id', 'history_before', 'history_after', 'postgres_system_identifier',
    'postgres_major', 'cases', 'api_containers', 'retained_backend_pid', 'contention_observed', 'cleanup_verified', 'outcome', 'test_code', 'worker']);
  const code = exact(v.test_code, ['source_sha', 'runner_sha256', 'files']);
  need(matches(SHA, testSourceSha) && code.source_sha === testSourceSha && matches(DIGEST, code.runner_sha256)
    && Object.values(exact(code.files, workerHelpers)).every(v => matches(DIGEST, v)), 'test-source-binding');
  transition(old, target);
  need(v.schema === ('provenance' in old ? 'social-monitor-image-schema-TEST-local-v1' : 'social-monitor-image-schema-TEST-v2')
    && v.outcome === 'passed' && same(v.old, oldReceipt(old))
    && same(v.target, binding) && v.history_before === hash(canonical(old.migrations))
    && matches(/^[A-Za-z0-9:_-]{8,128}$/, v.daemon_id)
    && v.history_after === hash(canonical(target.migrations)) && same(v.cases, cases)
    && v.postgres_major === 18 && matches(/^[1-9][0-9]{0,19}$/, v.postgres_system_identifier)
    && BigInt(String(v.postgres_system_identifier)) <= 18446744073709551615n
    && v.postgres_system_identifier !== '7688442011877063482'
    && Number.isSafeInteger(v.retained_backend_pid) && Number(v.retained_backend_pid) > 0
    && v.contention_observed === true && v.cleanup_verified === true, 'incomplete-evidence');
  const ids = array(v.api_containers);
  const workerIds = workerProof(v.worker, old, target, code);
  need(ids.length === 3 && new Set([...ids, ...workerIds]).size === 6 && ids.every(v => matches(ID, v)), 'api-evidence'); return v;
}
export function resource(value: unknown, r: Resource, nonce: string, binding: Binding,
  network: Resource, volume: Resource | undefined, root: string): Row {
  const v = owned(value, r, nonce, binding);
  if (r.kind === 'container') {
    containerNetwork(v, r, network); const mounts = array(v.Mounts).map(object);
    need(r.role === 'postgres' ? mounts.length === 1 && mounts[0]?.Type === 'volume'
      && mounts[0]?.Name === volume?.name && mounts[0]?.Destination === '/var/lib/postgresql'
      : r.role === 'first' ? mounts.length === 1 && mounts[0]?.Type === 'bind'
        && mounts[0]?.Source === path.join(root, 'initial') && mounts[0]?.Destination === '/app/prisma/migrations'
        && mounts[0]?.RW === false : mounts.length === 0 || r.role === 'redis' && mounts.length === 1
          && mounts[0]?.Type === 'tmpfs' && mounts[0]?.Destination === '/data', 'unexpected-mount');
  }
  return v;
}
export function cleanupOwned(resources: Owned[], absent: (r: Owned) => boolean,
  inspect: (r: Owned) => unknown, remove: (r: Owned) => void): string[] {
  const errors: string[] = [];
  for (const r of [...resources].reverse()) try {
    if (!absent(r)) { inspect(r); remove(r); }
    need(absent(r), 'cleanup-unconfirmed'); r.cleaned = true;
  } catch { errors.push(r.name); }
  return errors;
}
export async function run(o: Options): Promise<Row> {
  const root = o['test-directory']; await directory(root, true); await directory(o.source);
  need(path.basename(root).startsWith('TEST-image-schema-') && (await readdir(root)).length === 0
    && !root.startsWith(o.source + '/') && root !== o.source, 'fresh-test-directory');
  const initialInputs = await fileHash(o.inputs), data = inputs(await jsonFile(o.inputs));
  const { directory: candidateDirectory, ...binding } = data.target;
  // R is reviewed TEST code; T remains the separate exact candidate source.
  const testSource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  await directory(testSource);
  need(root !== testSource && !root.startsWith(testSource + '/'), 'fresh-test-directory');
  const target = await artifacts(candidateDirectory, binding);
  const phases = object(await jsonFile(path.join(candidateDirectory, 'phases.json')));
  need(phases.version === 2 && phases.phase === 'qualified' && phases.archive_bytes === target.archive_bytes, 'unqualified-candidate');
  for (const [key, value] of Object.entries(binding)) need(phases[key] === value, 'phase-binding');
  proof(phases.runtime_proof, binding, String(object(phases.runtime_proof).daemon_id), target);
  const end = Date.now() + 1_200_000; let deadline = end - 180_000;
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/nonexistent',
    LC_ALL: 'C', DOCKER_CONFIG: '/nonexistent', COMPOSE_DISABLE_ENV_FILE: '1' };
  let commandFailureRecorded = false;
  const execute = (program: string, args: string[], stdin = '', allowed = false, timeout = 60_000): Result => {
    need(Date.now() < deadline, 'test-deadline');
    const r = spawnSync(program, args, { cwd: o.source, env, input: stdin, encoding: 'utf8',
      timeout: Math.min(timeout, deadline - Date.now()), maxBuffer: 4_000_000 });
    if ((r.error || (!allowed && r.status !== 0)) && !commandFailureRecorded) {
      commandFailureRecorded = true;
      try {
        // This isolated TEST has synthetic data only. Retain bounded stderr in
        // its private directory, without recording arguments, env or SQL input.
        writeFileSync(path.join(root, 'command-failure.json'), JSON.stringify({ program,
          status: r.status, signal: r.signal, error: r.error?.name ?? null,
          stderr: (r.stderr ?? '').slice(0, 2000) }) + '\n', { flag: 'wx', mode: 0o600 });
      } catch {
        // A diagnostic write cannot replace the command failure below.
      }
    }
    need(!r.error && (allowed || r.status === 0), 'test-command-failed');
    return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  need(execute('git', ['rev-parse', 'HEAD']).stdout.trim() === binding.sha
    && !execute('git', ['status', '--porcelain', '--untracked-files=normal']).stdout.trim(), 'clean-target-source');
  const testCode = async (): Promise<Row> => {
    need(execute('git', ['-C', testSource, 'rev-parse', 'HEAD']).stdout.trim() === data.test_source_sha
      && !execute('git', ['-C', testSource, 'status', '--porcelain', '--untracked-files=normal']).stdout.trim(), 'clean-test-source');
    const files: Row = {};
    for (const name of workerHelpers) files[name] = (await fileHash(path.join(testSource, 'ops/release/hetzner', name))).sha256;
    return { source_sha: data.test_source_sha, files,
      runner_sha256: (await fileHash(fileURLToPath(import.meta.url))).sha256 };
  };
  const code = await testCode();
  if ('provenance' in data.old) {
    const tree = execute('git', ['rev-parse', `${data.old.sha}^{tree}`]).stdout.trim();
    need(tree === data.old.source_tree, 'local-source-tree-mismatch');
  }
  const old = 'provenance' in data.old
    ? await inspectLocalArchive(testSource, data.old, o.source)
    : await inspectArchive(testSource, data.old.archive, data.old);
  need(same(await inspectArchive(testSource, path.join(candidateDirectory, 'candidate.tar'), binding), target), 'target-archive-graph');
  transition(old, target);
  const host = o['docker-host'];
  const socket = localSocket(host); need(await realpath(socket) === socket && (await lstat(socket)).isSocket(), 'canonical-daemon');
  const raw = (args: string[], stdin = '', allowed = false, timeout = 60_000): Result =>
    execute('docker', ['--host', host, ...args], stdin, allowed, timeout);
  const daemon = (): string => {
    const v = object(JSON.parse(raw(['version', '--format', '{{json .Server}}']).stdout));
    const i = object(JSON.parse(raw(['info', '--format', '{{json .}}']).stdout));
    need(typeof v.Version === 'string' && /^29\./.test(v.Version) && i.OSType === 'linux'
      && ['amd64', 'x86_64'].includes(String(i.Architecture)) && typeof i.ID === 'string'
      && /^[A-Za-z0-9:_-]{8,128}$/.test(i.ID)
      && array(i.DriverStatus).some(v => same(v, ['driver-type', 'io.containerd.snapshotter.v1'])), 'native-docker29'); return i.ID;
  };
  const daemonId = daemon();
  const docker = (args: string[], stdin = '', allowed = false, timeout = 60_000): Result => {
    need(daemon() === daemonId, 'daemon-changed'); return raw(args, stdin, allowed, timeout);
  };
  const images = new Map<string, Row>();
  for (const m of [old, target]) {
    const inspected: unknown = JSON.parse(docker(['image', 'inspect', m.image_id]).stdout);
    images.set(m.image_id, 'provenance' in m ? localImage(inspected, m) : image(inspected, m));
  }
  for (const ref of [PG, REDIS]) {
    const rows = array(JSON.parse(docker(['image', 'inspect', ref]).stdout)); need(rows.length === 1, 'dependency-count');
    const v = object(rows[0]); need(DIGEST.test(String(v.Id)) && v.Os === 'linux' && v.Architecture === 'amd64'
      && array(v.RepoDigests).includes(ref), 'preloaded-pinned-dependency'); images.set(ref, v);
  }
  const nonce = randomBytes(12).toString('hex'), resources: Owned[] = [], passed: string[] = [], apiIds: string[] = [];
  let network: Owned | undefined, volume: Owned | undefined, pg: Owned | undefined;
  let systemId = '', before = '', after = '', retainedPid = 0, contended = false, cleanupOk = false, failure: unknown;
  let worker: unknown;
  const save = async (): Promise<void> => writeFile(path.join(root, 'progress.json'), JSON.stringify({
    scope: 'isolated-image-schema-TEST', old: data.old.image_id, target: binding, daemon_id: daemonId,
    resources, cases: passed, cleanup_verified: cleanupOk, outcome: failure ? 'failed' : 'incomplete',
    diagnostic: failure ? failureReason(failure) : null }) + '\n', { mode: 0o600 });
  const inspect = (r: Owned): Row => {
    const rows = array(JSON.parse(docker([r.kind, 'inspect', r.id ?? r.name]).stdout)); need(rows.length === 1, 'resource-count');
    need(network || r.kind !== 'container', 'owned-network');
    return resource(rows[0], r, nonce, binding, network ?? r, volume, root);
  };
  const create = async (role: Role, label: string, ref: string | null = null, args: string[] = [], cmd: string[] = []): Promise<Owned> => {
    const kind = role === 'network' ? 'network' : role === 'pgdata' ? 'volume' : 'container';
    const r: Owned = { role, kind, name: `sm-image-TEST-${nonce}-${label}`, reference: ref,
      image: ref ? String(images.get(ref)?.Id) : null, id: null, pending: true, cleaned: false };
    resources.push(r); await save();
    const labels = Object.entries({ 'io.social-monitor.ci-runtime': nonce, 'io.social-monitor.ci-runtime.role': role,
      'org.opencontainers.image.revision': binding.sha, 'social-monitor.ci-run-id': binding.ci_run_id }).flatMap(([k, v]) => ['--label', k + '=' + v]);
    const argv = kind === 'container' ? ['container', 'create', '--name', r.name, '--pull=never', ...labels,
      '--network', role === 'extract' ? 'none' : String(network?.name),
      ...(['postgres', 'redis', 'api'].includes(role) ? ['--network-alias', role] : []), ...args, String(ref), ...cmd]
      : [kind, 'create', '--driver', kind === 'network' ? 'bridge' : 'local', ...(kind === 'network' ? ['--internal'] : []), ...labels, r.name];
    r.id = docker(argv).stdout.trim(); r.pending = false; await save(); inspect(r); return r;
  };
  const exec = (r: Owned, args: string[], stdin = '', allowed = false): Result => {
    inspect(r); return docker(['exec', '-i', String(r.id), ...args], stdin, allowed);
  };
  const start = (r: Owned, attached = false): void => {
    inspect(r); docker(['start', ...(attached ? ['--attach'] : []), String(r.id)], '', false, 300_000);
    if (attached) { const s = object(inspect(r).State); need(!s.Running && s.ExitCode === 0, 'container-failed'); }
  };
  const stop = (r: Owned): void => { inspect(r); docker(['stop', '--time', '10', String(r.id)]); };
  const sql = (query: string, user = 'postgres'): string => {
    need(pg, 'owned-postgres'); return exec(pg, ['psql', '-XqAt', '-U', user, '-d', 'e2e', '-v', 'ON_ERROR_STOP=1'], query).stdout.trim();
  };
  const poll = async (check: () => boolean): Promise<void> => {
    for (let n = 0; n < 90; n++) { if (check()) return; await delay(500); } throw Error('test-observation-timeout');
  };
  const historyNow = (m: OldManifest): string => history(JSON.parse(sql(`SELECT coalesce(json_agg(json_build_object(
    'name',migration_name,'checksum',checksum,'finished_at',finished_at::text,'rolled_back_at',rolled_back_at::text)
    ORDER BY migration_name),'[]'::json) FROM public."_prisma_migrations";`)), m);
  try {
    network = await create('network', 'network'); volume = await create('pgdata', 'pgdata');
    const extract = await create('extract', 'extract', target.image_id, ['--entrypoint', '/usr/bin/true']);
    const extracted = path.join(root, 'extracted'); await mkdir(extracted, { mode: 0o755 }); inspect(extract);
    docker(['cp', extract.id + ':/app/prisma/migrations/.', extracted]);
    const plan = object(JSON.parse(execute('python3', ['-I', '-B', path.join(o.source, 'ops/ci/release-database-plan.py'),
      '--manifest', path.join(candidateDirectory, 'manifest.json'), '--source', o.source,
      '--extracted', extracted, '--initial', path.join(root, 'initial')]).stdout));
    pg = await create('postgres', 'postgres', PG, ['--mount', `type=volume,source=${volume.name},target=/var/lib/postgresql`,
      '-e', 'POSTGRES_DB=e2e', '-e', 'POSTGRES_PASSWORD=synthetic-e2e-only', '-e', 'PGDATA=/var/lib/postgresql/18/docker',
      '-e', 'POSTGRES_INITDB_ARGS=--auth-local=trust --auth-host=scram-sha-256'], ['postgres', '-c', 'shared_buffers=32MB', '-c', 'max_connections=15']);
    const redis = await create('redis', 'redis', REDIS, ['--tmpfs', '/data:rw,nosuid,nodev,size=16777216'], ['redis-server', '--save', '', '--appendonly', 'no']);
    start(pg); start(redis);
    // The entrypoint's temporary init server accepts Unix-socket probes, then
    // stops. TCP becomes available only on the final PostgreSQL server.
    await poll(() => exec(pg!, ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'e2e'], '', true).code === 0);
    need(/^18[0-9]{4}$/.test(sql('SHOW server_version_num;')), 'postgres18');
    systemId = sql('SELECT system_identifier::text FROM pg_control_system();');
    need(systemId !== '7688442011877063482' && /^[1-9][0-9]{0,19}$/.test(systemId), 'test-system-id'); sql(String(plan.roles_sql));
    const migrate = async (label: string, ref: string, first = false): Promise<void> => {
      const args = ['--entrypoint', '/app/node_modules/.bin/prisma', '-e',
        `DATABASE_URL=postgresql://${first ? 'e2e_api' : 'sm_e2e_migrator'}:synthetic-e2e-only@postgres:5432/e2e`];
      if (first) args.push('--mount', `type=bind,source=${root}/initial,target=/app/prisma/migrations,readonly`);
      start(await create(first ? 'first' : 'full', label, ref, args, ['migrate', 'deploy']), true);
    };
    await migrate('first10', old.image_id, true);
    exec(pg, ['mkdir', '-p', '/tmp/compat-bootstrap']);
    for (const [name, source] of Object.entries(object(plan.bootstrap_files))) {
      need((await fileHash(String(source))).sha256 === 'sha256:' + String(object(plan.bootstrap_hashes)[name]), 'bootstrap-changed');
      inspect(pg); docker(['cp', String(source), pg.id + ':/tmp/compat-bootstrap/' + name]);
    }
    const bootstrap = (phase: 'pre' | 'post'): void => {
      exec(pg!, ['psql', '-XqAt', '-U', 'sm_e2e_migrator', '-d', 'e2e', '-v', 'ON_ERROR_STOP=1',
        '-v', 'runtime_role=e2e_api', '-v', 'system_runtime_role=e2e_system',
        '-f', `/tmp/compat-bootstrap/reader-summary-publication-${phase}-migration.sql`]);
    };
    bootstrap('pre'); sql(String(plan.historical_create_sql), 'sm_e2e_migrator');
    await migrate('old-full', old.image_id); bootstrap('post'); before = historyNow(old);
    const environment = Object.entries(object(plan.api_environment)).flatMap(([k, v]) => ['-e', k + '=' + String(v)]);
    const api = async (label: string, ref: string): Promise<Owned> => {
      const r = await create('api', label, ref, environment); start(r); const stamp = () => {
        const s = object(inspect(r).State); need(s.Running === true, 'api-running'); return s.StartedAt;
      }; const started = stamp();
      await poll(() => { need(stamp() === started, 'api-restarted');
        const out = exec(r, ['/usr/local/bin/node', '--no-addons', '-e', API_PROCESS_IDENTITY + HTTP], '', true);
        if (out.code !== 0) return false; const value: unknown = JSON.parse(out.stdout);
        if (object(value).http_status !== 200) return false; ready(value); need(stamp() === started, 'api-restarted'); return true;
      }); apiIds.push(String(r.id)); return r;
    };
    const oldApi = await api('old-api', old.image_id); passed.push(cases[0]);
    const probeSource = await readFile(path.join(o.source, 'scripts/ci/image-schema-compatibility-probe.mjs'), 'utf8');
    need(hash(probeSource) === hash(execute('git', ['show', binding.sha + ':scripts/ci/image-schema-compatibility-probe.mjs']).stdout), 'probe-source-changed');
    const launch = async (ref: string, action: string, label = action): Promise<Owned> => {
      const r = await create('full', label, ref, [...environment, '--entrypoint', '/usr/local/bin/node'], ['--input-type=module', '-e', probeSource, action]); start(r); return r;
    };
    const barrier = async (r: Owned): Promise<number> => {
      let pid = 0; await poll(() => { need(object(inspect(r).State).Running === true, 'probe-not-running');
        const out = exec(r, ['/usr/local/bin/node', '-e', "process.stdout.write(require('node:fs').readFileSync('/tmp/compat-ready'))"], '', true);
        if (out.code !== 0) return false; need(/^[1-9][0-9]{0,9}$/.test(out.stdout), 'probe-pid'); pid = Number(out.stdout); return true;
      }); return pid;
    };
    const release = (r: Owned): void => { exec(r, ['/usr/local/bin/node', '-e', "require('node:fs').writeFileSync('/tmp/compat-go','1')"]); };
    const finished = (r: Owned, action: string): Row => {
      inspect(r); need(docker(['wait', String(r.id)]).stdout.trim() === '0' && object(inspect(r).State).ExitCode === 0, 'probe-failed');
      const result = exact(JSON.parse(docker(['logs', '--tail', '1', String(r.id)]).stdout), ['action', 'passed', 'retained_pid']);
      need(result.action === action && result.passed === true, 'probe-result'); return result;
    };
    const row = (): Row => object(JSON.parse(sql("SELECT json_build_object('status',status,'metadata',failure_metadata) FROM scan_attempts WHERE scan_job_id='abababab-4444-4444-8444-444444444444'")));
    const retained = await launch(old.image_id, 'retained'); retainedPid = await barrier(retained);
    await migrate('new-full', target.image_id); after = historyNow(target);
    finished(await launch(target.image_id, 'failed'), 'failed'); need(same(row(), { status: 'FAILED', metadata: { category: 'TEST' } }), 'new-metadata');
    release(retained); need(finished(retained, 'retained').retained_pid === retainedPid, 'retained-pid');
    need(same(row(), { status: 'RUNNING', metadata: null }), 'old-running-metadata'); passed.push(cases[1]);
    finished(await launch(target.image_id, 'failed', 'failed-again'), 'failed');
    finished(await launch(old.image_id, 'succeeded'), 'succeeded'); need(same(row(), { status: 'SUCCEEDED', metadata: null }), 'old-success-metadata');
    sql(`DO $$BEGIN BEGIN UPDATE scan_attempts SET failure_metadata='[]'::jsonb; RAISE EXCEPTION 'CHECK accepted array'; EXCEPTION WHEN check_violation THEN NULL; END;
      BEGIN UPDATE scan_attempts SET failure_metadata='{"new":true}'::jsonb; RAISE EXCEPTION 'CHECK accepted terminal metadata'; EXCEPTION WHEN check_violation THEN NULL; END; END$$;`);
    need(sql("SELECT convalidated FROM pg_constraint WHERE conname='scan_attempt_failure_metadata_object'") === 't', 'check-preserved'); passed.push(cases[2]);
    const holder = await launch(target.image_id, 'hold'), holderPid = await barrier(holder);
    const contender = await launch(old.image_id, 'running');
    await poll(() => sql(`SELECT count(*) FROM pg_stat_activity WHERE ${holderPid}=ANY(pg_blocking_pids(pid))`) === '1'); contended = true;
    release(holder); finished(holder, 'hold'); finished(contender, 'running');
    need(same(row(), { status: 'RUNNING', metadata: null }), 'contended-metadata'); passed.push(cases[3]);
    for (const [label, ref] of [['old-scope', old.image_id], ['new-scope', target.image_id]] as const) finished(await launch(ref, 'scope', label), 'scope');
    passed.push(cases[4]); stop(oldApi); const newApi = await api('new-api', target.image_id); stop(newApi);
    await api('rollback-api', old.image_id); finished(await launch(old.image_id, 'succeeded', 'rollback-writer'), 'succeeded');
    need(historyNow(target) === after && same(row(), { status: 'SUCCEEDED', metadata: null }), 'rollback-schema-or-data'); passed.push(cases[5]);
    const helper = path.join(testSource, 'ops/release/hetzner/test_image_worker_qualification.py');
    const workerEnvironment = object(JSON.parse(execute('python3', ['-I', '-B', helper, '--environment']).stdout));
    need(Object.entries(workerEnvironment).length <= 64 && Object.entries(workerEnvironment)
      .every(([key, value]) => /^[A-Z0-9_]+$/.test(key) && typeof value === 'string' && value.length <= 4096), 'worker-environment');
    const workers = [];
    for (const stage of ['old', 'new', 'rollback']) {
      const r = await create('full', 'worker-' + stage, stage === 'new' ? target.image_id : old.image_id,
        ['--label', 'com.docker.compose.project=sm-image-TEST-' + nonce,
          '--label', 'com.docker.compose.service=jev-intelligence-worker', '--memory', '768m', '--cpus', '1',
          '--pids-limit', '128', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          ...Object.entries(workerEnvironment).flatMap(([key, value]) => ['-e', key + '=' + String(value)])]);
      workers.push({ stage, id: r.id, name: r.name });
    }
    const imageBinding = (m: OldManifest): Row => 'provenance' in m
      ? { sha: m.sha, source_tree: m.source_tree, provenance: m.provenance, image_id: m.image_id }
      : { sha: m.sha, ci_run_id: m.ci_run_id, image_id: m.image_id };
    let observed: Result;
    try {
      observed = execute('python3', ['-I', '-B', helper], JSON.stringify({ docker_host: host, daemon_id: daemonId,
        nonce, network: { id: network.id, name: network.name }, postgres: { id: pg.id, name: pg.name, image_id: pg.image },
        system_id: systemId, old: imageBinding(old), target: imageBinding(target), workers, environment: workerEnvironment,
        test_code: { source_sha: code.source_sha, files: code.files } }), true, 300_000);
      const workerFailure = observed.stderr.match(/^image-worker-TEST: ([a-z-]{1,64})\n$/)?.[1];
      need(observed.code === 0, workerFailure ?? 'worker-native-observation');
    } catch (original) {
      for (const [index, w] of workers.entries()) try {
        const ownedWorker = resources.find(r => r.id === w.id);
        need(ownedWorker, 'worker-container-binding'); inspect(ownedWorker);
        const logs = docker(['logs', '--tail', '100', String(w.id)], '', true);
        // Retain only owned synthetic workers' bounded streams before cleanup.
        writeFileSync(path.join(root, `worker-${index}-failure.json`), JSON.stringify({
          status: logs.code, stdout: logs.stdout.slice(-3000), stderr: logs.stderr.slice(-3000),
        }) + '\n', { flag: 'wx', mode: 0o600 });
      } catch {
        // Best-effort diagnostics preserve the original failure and cleanup budget.
      }
      throw original;
    }
    worker = JSON.parse(observed.stdout);
    need(same(workerProof(worker, old, target, code), workers.map(w => w.id)), 'worker-container-binding');
    need(historyNow(target) === after, 'worker-schema-changed'); passed.push(cases[6]);
    await artifacts(candidateDirectory, binding); need((await fileHash(data.old.archive, 10_000_000_000)).sha256 === old.archive_sha256
      && (await fileHash(o.inputs)).sha256 === initialInputs.sha256, 'inputs-changed');
    need(execute('git', ['rev-parse', 'HEAD']).stdout.trim() === binding.sha
      && !execute('git', ['status', '--porcelain', '--untracked-files=normal']).stdout.trim(), 'target-source-changed');
    need(same(await testCode(), code), 'test-source-changed');
  } catch (e) { failure = e; }
  finally {
    deadline = end;
    const errors = cleanupOwned(resources, r => {
      const out = docker([r.kind, 'inspect', r.id ?? r.name], '', true); if (out.code === 0) return false;
      need(out.code === 1 && out.stderr.includes(r.id ?? r.name)
        && /No such (?:object|container|network|volume)|network [A-Za-z0-9_-]+ not found/i.test(out.stderr), 'cleanup-unconfirmed'); return true;
    }, inspect, r => { docker([r.kind, 'rm', ...(r.kind === 'container' ? ['-f'] : []), r.id ?? r.name]); });
    cleanupOk = errors.length === 0; if (!cleanupOk) failure = Error('cleanup-incomplete'); await save();
  }
  need(!failure, failureReason(failure));
  need(Date.now() < end, 'test-deadline');
  const result = complete({ schema: 'provenance' in old ? 'social-monitor-image-schema-TEST-local-v1' : 'social-monitor-image-schema-TEST-v2',
    old: oldReceipt(old), target: binding, daemon_id: daemonId, history_before: before, history_after: after,
    postgres_system_identifier: systemId, postgres_major: 18, cases: passed, api_containers: apiIds,
    retained_backend_pid: retainedPid, contention_observed: contended, cleanup_verified: cleanupOk,
    test_code: code, worker, outcome: 'passed' }, old, target, binding, data.test_source_sha);
  await writeFile(path.join(root, 'proof.json'), JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 }); return result;
}
const HTTP = `const h=require('node:http');const r=h.get('http://127.0.0.1:3000/ready',{timeout:4000},res=>{
let n=0;const b=[];res.on('data',v=>{n+=v.length;if(n>262144)r.destroy();else b.push(v)});res.on('end',()=>{
try{console.log(JSON.stringify({http_status:res.statusCode,node_version:process.versions.node,body:JSON.parse(Buffer.concat(b))}))}catch{process.exitCode=1}})});
r.on('error',()=>{process.exitCode=1});r.on('timeout',()=>r.destroy());setTimeout(()=>{r.destroy();process.exitCode=1},5000).unref();`;
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve().then(() => run(options(process.argv.slice(2)))).then(v => process.stdout.write(JSON.stringify(v) + '\n')).catch((e: unknown) => {
    process.stderr.write('image-schema-TEST: ' + failureReason(e) + '\n'); process.exitCode = 1;
  });
}
