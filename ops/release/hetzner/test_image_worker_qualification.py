"""Finite, paused actual-image TEST; the caller owns and removes every resource.

This exercises packaged worker bootstrap, the SIGTERM module-drain marker and
session absence after exit on an already expanded TEST schema. It does not prove
pool.end() during drain, jobs, provider calls, cohort cutover, crash recovery,
production authority, or deletion of live data.
"""
import hashlib
import json
from pathlib import Path
import re
import sys
import time

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from contract import Denied, canonical, digest, require
from operator_adapter import Runner
from operator_config import DIGEST, SHA, RUN, SYSTEM_ID, decode, exact, match
from operator_probe import worker_capability, worker_probe, worker_drain
from worker_host import SERVICE, WorkerHost
from image_test_profile import TEST_POSTGRES_PASSWORD, worker_environment, validate_worker_environment

HELPERS = ('test_image_worker_qualification.py', 'image_test_profile.py', 'operator_probe.py',
           'worker_host.py', 'operator_adapter.py', 'operator_config.py', 'contract.py',
           'image_local_archive.py', 'archive.py', 'bounds.py')
STAGES = ('old', 'new', 'rollback')
NO_RESTART = {'Name': 'no', 'MaximumRetryCount': 0}
WORK_TABLES = ('summary_jobs', 'reader_summary_jobs', 'reader_summary_daily_model_jobs',
               'reader_value_assessments', 'outbox_events', 'feed_items',
               'reader_preliminary_publications', 'reader_preliminary_publication_sources')
EMPTY_WORK_SQL = 'SELECT json_build_object(' + ','.join(
    "'%s',(SELECT count(*) FROM public.%s)" % (name, name) for name in WORK_TABLES) + ');'
POOL_SQL = ("SELECT count(*) FROM pg_stat_activity WHERE datname='e2e' AND usename='e2e_system' "
            "AND application_name='social-monitor/runtime/intelligence-worker';")
ROLE_SQL = ("SELECT json_build_object('login',rolcanlogin,'super',rolsuper,'bypass',rolbypassrls,"
            "'createdb',rolcreatedb,'createrole',rolcreaterole,'replication',rolreplication,"
            "'inherit',rolinherit,'system',pg_has_role(rolname,"
            "'social_monitor_tenant_system_runtime','MEMBER')) FROM pg_roles WHERE rolname='e2e_system';")


def request(value):
    exact(value, ('docker_host', 'daemon_id', 'nonce', 'network', 'postgres', 'system_id',
                  'old', 'target', 'workers', 'environment', 'test_code'))
    require(match(r'unix:///[A-Za-z0-9_./-]+/docker\.sock', value['docker_host']) and
            str(Path(value['docker_host'][7:])) == value['docker_host'][7:] and
            '..' not in Path(value['docker_host'][7:]).parts, 'worker-test-daemon')
    require(match(r'[A-Za-z0-9:_-]{8,128}', value['daemon_id']) and
            match(r'[0-9a-f]{24}', value['nonce']) and
            match(r'[1-9][0-9]{0,19}', value['system_id']) and value['system_id'] != SYSTEM_ID,
            'worker-test-identity')
    for side in ('old', 'target'):
        binding = value[side]
        if side == 'old' and binding.get('provenance') == 'hetzner-local':
            exact(binding, ('sha', 'source_tree', 'provenance', 'image_id'))
            require(match(SHA, binding['sha']) and match(SHA, binding['source_tree']) and
                    match(DIGEST, binding['image_id']), 'worker-test-image')
        else:
            exact(binding, ('sha', 'ci_run_id', 'image_id'))
            require(all(match(pattern, binding[key]) for key, pattern in
                        (('sha', SHA), ('ci_run_id', RUN), ('image_id', DIGEST))), 'worker-test-image')
    require(value['old']['image_id'] != value['target']['image_id'], 'worker-test-image')
    for key, fields in (('network', ('id', 'name')), ('postgres', ('id', 'name', 'image_id'))):
        exact(value[key], fields)
        require(match(r'[0-9a-f]{64}', value[key]['id']) and
                value[key]['name'] == 'sm-image-TEST-' + value['nonce'] + '-' + key, 'worker-test-resource')
    require(match(DIGEST, value['postgres']['image_id']), 'worker-test-resource')
    require(type(value['workers']) is list and len(value['workers']) == 3, 'worker-test-workers')
    for stage, worker in zip(STAGES, value['workers']):
        exact(worker, ('stage', 'id', 'name'))
        require(worker['stage'] == stage and match(r'[0-9a-f]{64}', worker['id']) and
                worker['name'] == 'sm-image-TEST-' + value['nonce'] + '-worker-' + stage,
                'worker-test-workers')
    require(len({item['id'] for item in value['workers']}) == 3, 'worker-test-workers')
    validate_worker_environment(value['environment'])
    exact(value['test_code'], ('source_sha', 'files'))
    require(match(SHA, value['test_code']['source_sha']), 'worker-test-source')
    exact(value['test_code']['files'], HELPERS)
    require(all(match(DIGEST, v) for v in value['test_code']['files'].values()), 'worker-test-source')
    return value


def environment(entries):
    require(type(entries) is list and all(type(v) is str and '=' in v for v in entries), 'worker-image-env')
    pairs = [entry.split('=', 1) for entry in entries]
    require(all(key for key, _ in pairs) and len({key for key, _ in pairs}) == len(pairs), 'worker-image-env')
    return dict(pairs)


def owner(value, ident, role, data):
    labels = value.get('Config', value).get('Labels') or {}
    require(value.get('Id') == ident and labels.get('io.social-monitor.ci-runtime') == data['nonce'] and
            labels.get('io.social-monitor.ci-runtime.role') == role and
            labels.get('org.opencontainers.image.revision') == data['target']['sha'] and
            labels.get('social-monitor.ci-run-id') == data['target']['ci_run_id'], 'worker-test-owner')


def container_network(value, data):
    host, networks = value['HostConfig'], value['NetworkSettings']['Networks']
    require(host['NetworkMode'] == data['network']['name'] and
            set(networks) == {data['network']['name']} and
            not host.get('Privileged') and not host.get('PublishAllPorts') and
            not host.get('PortBindings') and not host.get('CapAdd') and not host.get('Devices') and
            host.get('PidMode') in ('', None) and host.get('IpcMode') in ('private', '') and
            all(not ports for ports in value['NetworkSettings'].get('Ports', {}).values()), 'worker-test-network')
    endpoint = networks[data['network']['name']]
    require(endpoint['NetworkID'] == data['network']['id'] or
            endpoint['NetworkID'] == '' and value['State']['Status'] == 'created' and
            value['State']['Running'] is False and value['State']['Pid'] == 0, 'worker-test-network')


def worker_container(value, worker, image, data):
    binding = data['target' if worker['stage'] == 'new' else 'old']
    owner(value, worker['id'], 'full', data)
    container_network(value, data)
    config, inherited = value['Config'], image['Config']
    labels = inherited['Labels']
    origin = (labels.get('org.social-monitor.tree') == binding['source_tree'] and
              labels.get('org.social-monitor.build-origin') == 'hetzner-local' and
              'social-monitor.ci-run-id' not in labels) if binding.get('provenance') == 'hetzner-local' else (
                  labels.get('social-monitor.ci-run-id') == binding['ci_run_id'])
    require(value['Image'] == image['Id'] == binding['image_id'] and
            config['Image'] == binding['image_id'] and value['Name'] == '/' + worker['name'] and
            image['Os'] == 'linux' and image['Architecture'] == 'amd64' and
            labels.get('org.opencontainers.image.revision') == binding['sha'] and origin, 'worker-test-image')
    require(not value['Mounts'] and not value['HostConfig'].get('Binds') and
            not value['HostConfig'].get('Mounts') and not value['HostConfig'].get('Tmpfs') and
            not inherited.get('Volumes') and
            all(config.get(k) == inherited.get(k) for k in ('Entrypoint', 'Cmd', 'WorkingDir', 'User')),
            'worker-test-packaged-process')
    require(config['Labels'].get('com.docker.compose.project') == 'sm-image-TEST-' + data['nonce'] and
            config['Labels'].get('com.docker.compose.service') == SERVICE and
            environment(config['Env']) == {**environment(inherited['Env']), **data['environment']} and
            value['HostConfig']['RestartPolicy'] == NO_RESTART and value['RestartCount'] == 0,
            'worker-test-composition')
    return value


def empty_work(value):
    exact(value, WORK_TABLES)
    require(all(type(n) is int and n == 0 for n in value.values()), 'worker-test-work-present')


def logs_ready(raw, preliminary):
    text = re.sub(r'\x1b\[[0-9;]*m', '', raw.decode('utf-8', errors='strict'))
    require(not any(phrase in text for phrase in ('reader value scoring health',
            'reader value cleanup failed', 'preliminary publication cleanup failed')), 'worker-test-loop-failed')
    ticks = [line.split('reader value scoring tick ', 1)[1] for line in text.splitlines()
             if 'reader value scoring tick ' in line]
    for line in ticks:
        fields = dict(re.findall(r'([A-Za-z]+)=([^\s]+)', line))
        require(fields.get('health') == 'ok' and all(fields.get(k) == '0' for k in
                ('discovered', 'retained', 'dispatched', 'assessed', 'failed', 'retries', 'unknownUsage')),
                'worker-test-work-dispatched')
    clean = any('reader value cleanup completed ' in line and 'health=ok' in line for line in text.splitlines())
    preliminary_clean = 'preliminary publication cleanup completed scanned=0 erased=0' in text
    return bool(ticks) and clean and (not preliminary or preliminary_clean)


class TestRuntime:
    def __init__(self, data, runner=None):
        self.data, self.runner = request(data), runner or Runner(seconds=270, command_seconds=15)
        self.core = {'project': 'sm-image-TEST-' + data['nonce']}

    def run(self, argv, **kwargs):
        require(argv[0] == '/usr/bin/docker', 'worker-test-command')
        return self.runner.run([argv[0], '--host', self.data['docker_host'], *argv[1:]], **kwargs)

    def docker(self, *args, **kwargs):
        return self.run(['/usr/bin/docker', *args], **kwargs)

    def inspect(self, kind, ident):
        values = decode(self.docker(kind, 'inspect', ident), 2 * 1024**2)
        require(type(values) is list and len(values) == 1, 'worker-test-inspect')
        return values[0]

    def sql(self, query):
        return self.docker('exec', '-i', self.data['postgres']['id'], 'psql', '-XqAt', '-U',
                           'postgres', '-d', 'e2e', '-v', 'ON_ERROR_STOP=1',
                           data=query.encode(), limit=8192).decode().strip()

    def recheck(self):
        folder = Path(__file__).resolve().parent
        for name, expected in self.data['test_code']['files'].items():
            path = folder / name
            require(path.resolve() == path and path.is_file() and
                    'sha256:' + hashlib.sha256(path.read_bytes()).hexdigest() == expected, 'worker-test-source')
        info = decode(self.docker('info', '--format', '{{json .}}'))
        require(info['ID'] == self.data['daemon_id'] and info['OSType'] == 'linux' and
                info['Architecture'] in ('amd64', 'x86_64') and
                ['driver-type', 'io.containerd.snapshotter.v1'] in info['DriverStatus'], 'worker-test-daemon')
        network = self.inspect('network', self.data['network']['id'])
        owner(network, self.data['network']['id'], 'network', self.data)
        require(network['Name'] == self.data['network']['name'] and network['Internal'] is True and
                network['Driver'] == 'bridge', 'worker-test-network')
        pg = self.inspect('container', self.data['postgres']['id'])
        owner(pg, self.data['postgres']['id'], 'postgres', self.data)
        container_network(pg, self.data)
        require(pg['Image'] == self.data['postgres']['image_id'] and pg['State']['Running'] is True and
                self.sql('SELECT system_identifier::text FROM pg_control_system();') == self.data['system_id'],
                'worker-test-database')

    def no_work(self):
        empty_work(decode(self.sql(EMPTY_WORK_SQL).encode(), 8192))

    def sessions(self):
        value = self.sql(POOL_SQL)
        require(match(r'[0-9]{1,3}', value), 'worker-test-pool-count')
        return int(value)

    def worker(self, item):
        binding = self.data['target' if item['stage'] == 'new' else 'old']
        return worker_container(self.inspect('container', item['id']), item,
                                self.inspect('image', binding['image_id']), self.data)


def wait(check, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if check():
            return
        time.sleep(0.25)
    raise Denied('worker-test-observation-timeout')


def qualify(runtime):
    data = runtime.data
    runtime.recheck()
    require(decode(runtime.sql(ROLE_SQL).encode()) == {
        'login': True, 'super': False, 'bypass': False, 'createdb': False,
        'createrole': False, 'replication': False, 'inherit': True, 'system': True}, 'worker-test-role')
    runtime.no_work()
    require(runtime.sessions() == 0, 'worker-test-existing-pool')
    for item in data['workers']:
        value = runtime.worker(item)
        require(value['State']['Status'] == 'created' and value['State']['Running'] is False,
                'worker-test-already-started')
    # This is the existing disposable TEST login, not a new role or capability.
    runtime.sql(f"ALTER ROLE e2e_system PASSWORD '{TEST_POSTGRES_PASSWORD}';")
    results = []
    for item in data['workers']:
        runtime.recheck(); runtime.no_work()
        require(runtime.sessions() == 0, 'worker-test-existing-pool')
        runtime.docker('start', item['id'])
        peak = 0
        def bootstrapped():
            nonlocal peak
            value = runtime.worker(item)
            require(value['State']['Running'] is True and not value['State']['Restarting'], 'worker-test-exited')
            count = runtime.sessions()
            require(count <= 2, 'worker-test-pool-budget'); peak = max(peak, count)
            return WorkerHost(None).signal_ready(value) and peak > 0 and logs_ready(
                runtime.docker('logs', '--tail', '1000', item['id'], limit=2 * 1024**2), item['stage'] == 'new')
        wait(bootstrapped, 45)
        before = runtime.worker(item)
        binding = {'container_id': item['id'], 'image_id': before['Image']}
        worker_capability(runtime, runtime, binding)
        worker_probe(runtime, runtime, {**binding,
            'sha': data['target' if item['stage'] == 'new' else 'old']['sha'],
            'runtime_sha256': WorkerHost.cohort_policy_v1(before),
            'restart_policy_sha256': digest(NO_RESTART)}, cohort=True)
        runtime.no_work()
        host = WorkerHost(runtime)
        host.restart(item['id'], NO_RESTART)
        signal_since = str(int(time.time() * 1000))
        host.term(item['id'])
        wait(lambda: runtime.worker(item)['State']['Running'] is False, 20)
        drain = worker_drain(runtime, runtime, {**binding, 'signal_since_ms': signal_since,
            'started_at_sha256': digest(before['State']['StartedAt']), 'restart_count': '0'})
        wait(lambda: runtime.sessions() == 0, 5)
        runtime.no_work()
        require(logs_ready(runtime.docker('logs', '--tail', '1000', item['id'], limit=2 * 1024**2),
                           item['stage'] == 'new'), 'worker-test-final-logs')
        results.append({'stage': item['stage'], **binding, 'started_at_sha256': digest(before['State']['StartedAt']),
                        'observed_pool_max': peak, 'sessions_absent_after_exit': True, 'empty_work': True,
                        'bootstrap': True, 'drain_marker': drain['marker'],
                        'preliminary_empty_cleanup': item['stage'] == 'new'})
    runtime.recheck()
    return {'schema': 'social-monitor-image-worker-TEST-v1', 'test_code': data['test_code'],
            'workers': results, 'scope': 'paused-bootstrap-and-drain', 'outcome': 'observed'}


if __name__ == '__main__':
    try:
        require(sys.flags.isolated and sys.flags.dont_write_bytecode, 'worker-test-interpreter')
        if sys.argv[1:] == ['--environment']:
            result = worker_environment()
        else:
            require(sys.argv[1:] == [], 'worker-test-arguments')
            result = qualify(TestRuntime(decode(sys.stdin.buffer.read(65537), 65536)))
        sys.stdout.buffer.write(canonical(result) + b'\n')
    except Exception as error:
        reason = str(error) if isinstance(error, Denied) and match(r'[a-z-]{1,80}', str(error)) else 'worker-test-failed'
        sys.stderr.write('image-worker-TEST: ' + reason + '\n')
        sys.exit(1)
