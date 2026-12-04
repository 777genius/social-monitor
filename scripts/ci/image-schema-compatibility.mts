import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, lstat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { API_PROCESS_IDENTITY, failureReason } from './candidate-runtime.mts';
import { DIGEST, SHA, RUN, ID, PG, REDIS, need, exact, object, array, same, hash, canonical,
  directory, fileHash, jsonFile, artifacts, manifest, history, ready, proof, owned, containerNetwork } from './candidate-runtime-contract.mts';
import type { Binding, Manifest, Resource, Row, Role } from './candidate-runtime-contract.mts';

const cases = ['old-api', 'retained-old-writer', 'metadata-transitions', 'writer-contention',
  'scoped-roles', 'new-api-and-old-image-rollback'] as const;
const suffix = ['20261130130000_scan_attempt_failure_metadata', '20261204110000_scan_attempt_legacy_metadata_compatibility',
  '20261204120000_reader_preliminary_publications', '20261204121000_reader_preliminary_publication_commands'];
const keys = ['inputs', 'source', 'test-directory', 'docker-host'] as const;
type Options = Record<typeof keys[number], string>;
type Old = Omit<Binding, 'manifest_sha256'> & { archive: string };
interface Inputs { old: Old; target: Binding & { directory: string } }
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
  const v = exact(value, ['old', 'target']);
  for (const [side, extra] of [['old', 'archive'], ['target', 'directory']] as const) {
    const b = exact(v[side], ['sha', 'ci_run_id', 'image_id', 'archive_sha256', extra,
      ...(side === 'target' ? ['manifest_sha256'] : [])]);
    need(matches(SHA, b.sha) && matches(RUN, b.ci_run_id)
      && ['image_id', 'archive_sha256', ...(side === 'target' ? ['manifest_sha256'] : [])]
        .every(k => matches(DIGEST, b[k]))
      && typeof b[extra] === 'string' && path.isAbsolute(String(b[extra])), 'input-binding');
  }
  return v as unknown as Inputs;
}
export function transition(old: Manifest, target: Manifest): void {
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
export function complete(value: unknown, old: Manifest, target: Manifest, binding: Binding): Row {
  const v = exact(value, ['schema', 'old', 'target', 'daemon_id', 'history_before', 'history_after', 'postgres_system_identifier',
    'postgres_major', 'cases', 'api_containers', 'retained_backend_pid', 'contention_observed', 'cleanup_verified', 'outcome']);
  transition(old, target);
  need(v.schema === 'social-monitor-image-schema-TEST-v1' && v.outcome === 'passed'
    && same(v.old, { sha: old.sha, ci_run_id: old.ci_run_id, image_id: old.image_id, archive_sha256: old.archive_sha256 })
    && same(v.target, binding) && v.history_before === hash(canonical(old.migrations))
    && matches(/^[A-Za-z0-9:_-]{8,128}$/, v.daemon_id)
    && v.history_after === hash(canonical(target.migrations)) && same(v.cases, cases)
    && v.postgres_major === 18 && matches(/^[1-9][0-9]{0,19}$/, v.postgres_system_identifier)
    && BigInt(String(v.postgres_system_identifier)) <= 18446744073709551615n
    && v.postgres_system_identifier !== '7688442011877063482'
    && Number.isSafeInteger(v.retained_backend_pid) && Number(v.retained_backend_pid) > 0
    && v.contention_observed === true && v.cleanup_verified === true, 'incomplete-evidence');
  const ids = array(v.api_containers);
  need(ids.length === 3 && new Set(ids).size === 3 && ids.every(v => matches(ID, v)), 'api-evidence'); return v;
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
  need(fileURLToPath(import.meta.url) === path.join(o.source, 'scripts/ci/image-schema-compatibility.mts'), 'fixed-test-source');
  const target = await artifacts(candidateDirectory, binding);
  const phases = object(await jsonFile(path.join(candidateDirectory, 'phases.json')));
  need(phases.version === 2 && phases.phase === 'qualified' && phases.archive_bytes === target.archive_bytes, 'unqualified-candidate');
  for (const [key, value] of Object.entries(binding)) need(phases[key] === value, 'phase-binding');
  proof(phases.runtime_proof, binding, String(object(phases.runtime_proof).daemon_id), target);
  const end = Date.now() + 1_200_000; let deadline = end - 180_000;
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/nonexistent',
    LC_ALL: 'C', DOCKER_CONFIG: '/nonexistent', COMPOSE_DISABLE_ENV_FILE: '1' };
  const execute = (program: string, args: string[], stdin = '', allowed = false, timeout = 60_000): Result => {
    need(Date.now() < deadline, 'test-deadline');
    const r = spawnSync(program, args, { cwd: o.source, env, input: stdin, encoding: 'utf8',
      timeout: Math.min(timeout, deadline - Date.now()), maxBuffer: 4_000_000 });
    need(!r.error && (allowed || r.status === 0), 'test-command-failed');
    return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  need(execute('git', ['rev-parse', 'HEAD']).stdout.trim() === binding.sha
    && !execute('git', ['status', '--porcelain', '--untracked-files=normal']).stdout.trim(), 'clean-target-source');
  const old = await inspectArchive(o.source, data.old.archive, data.old);
  need(same(await inspectArchive(o.source, path.join(candidateDirectory, 'candidate.tar'), binding), target), 'target-archive-graph');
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
  for (const m of [old, target]) images.set(m.image_id, image(JSON.parse(docker(['image', 'inspect', m.image_id]).stdout), m));
  for (const ref of [PG, REDIS]) {
    const rows = array(JSON.parse(docker(['image', 'inspect', ref]).stdout)); need(rows.length === 1, 'dependency-count');
    const v = object(rows[0]); need(DIGEST.test(String(v.Id)) && v.Os === 'linux' && v.Architecture === 'amd64'
      && array(v.RepoDigests).includes(ref), 'preloaded-pinned-dependency'); images.set(ref, v);
  }
  const nonce = randomBytes(12).toString('hex'), resources: Owned[] = [], passed: string[] = [], apiIds: string[] = [];
  let network: Owned | undefined, volume: Owned | undefined, pg: Owned | undefined;
  let systemId = '', before = '', after = '', retainedPid = 0, contended = false, cleanupOk = false, failure: unknown;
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
  const historyNow = (m: Manifest): string => history(JSON.parse(sql(`SELECT coalesce(json_agg(json_build_object(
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
    start(pg); start(redis); await poll(() => exec(pg!, ['pg_isready', '-U', 'postgres', '-d', 'e2e'], '', true).code === 0);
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
    await artifacts(candidateDirectory, binding); need((await fileHash(data.old.archive, 10_000_000_000)).sha256 === old.archive_sha256
      && (await fileHash(o.inputs)).sha256 === initialInputs.sha256, 'inputs-changed');
    need(execute('git', ['rev-parse', 'HEAD']).stdout.trim() === binding.sha
      && !execute('git', ['status', '--porcelain', '--untracked-files=normal']).stdout.trim(), 'target-source-changed');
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
  const result = complete({ schema: 'social-monitor-image-schema-TEST-v1', old: { sha: old.sha, ci_run_id: old.ci_run_id,
    image_id: old.image_id, archive_sha256: old.archive_sha256 }, target: binding, daemon_id: daemonId, history_before: before, history_after: after,
    postgres_system_identifier: systemId, postgres_major: 18, cases: passed, api_containers: apiIds,
    retained_backend_pid: retainedPid, contention_observed: contended, cleanup_verified: cleanupOk, outcome: 'passed' }, old, target, binding);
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
