"""One fixed X container, native launch ownership, and existing application idle lock."""
from contextlib import contextmanager
from datetime import datetime
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
from contract import DIGEST, KEY, Denied, atomic, digest, read_json, require, trusted
from host import Host, failed_command
import x_config
from x_config import load as load_x_config
from worker_host import WorkerHost
from x_archive import GUARD, guard_source, image_environment_digest
from x_network import capsule, network_name

SERVICE = 'social-x-collector'
CONTAINER = 'platform-social-monitor-social-x-collector-1'
RUNTIME = Path('/srv/platform/projects/social-monitor/pipeline/from-do/runtime/x-collector')
SECRETS = '/srv/platform/projects/social-monitor/pipeline/from-do/secrets/x-collector'
LAUNCH = Path('/var/data/social-monitor/control/deploy-state')
MOUNTS = {(SECRETS, '/run/social-monitor-x', False),
          (str(RUNTIME), '/var/lib/social-monitor-x', True),
          (str(LAUNCH), '/run/social-monitor-x-launch-state', False)}
PROBE = '''import json,grpc
from x_collector.config import XCollectorSettings
from x_collector.v1 import x_collector_pb2 as p,x_collector_pb2_grpc as g
s=XCollectorSettings.from_env()
port=s.grpc_bind.rsplit(':',1)[-1]
assert port.isdigit() and 0<int(port)<65536
with grpc.insecure_channel('127.0.0.1:'+port) as channel:
 r=g.XCollectorServiceStub(channel).CheckHealth(p.CheckHealthRequest(),timeout=5,
  metadata=(('authorization','Bearer '+s.service_token),) if s.service_token else ())
 assert r.collector_engine=='scweet' and r.status in (p.X_COLLECTOR_HEALTH_STATUS_SERVING,p.X_COLLECTOR_HEALTH_STATUS_DEGRADED)
print(json.dumps({'ready':True}))
'''

# A host-side Docker timeout cannot terminate the in-container exec process.
# This fixed supervisor owns the refresh child and reaps it before releasing
# the foreground native launch guard. Timed-out effects remain non-replayable.
REFRESH_SUPERVISOR = '''import ctypes,json,os,selectors,signal,subprocess,sys,time
TIMEOUT_SECONDS = 45
PR_SET_PDEATHSIG = 1
supervisor_pid = os.getpid()
libc = ctypes.CDLL(None,use_errno=True)
libc.prctl.argtypes = [ctypes.c_int,ctypes.c_ulong,ctypes.c_ulong,ctypes.c_ulong,ctypes.c_ulong]
libc.prctl.restype = ctypes.c_int
def bind_parent():
 # This single-threaded owner binds death before exec imports maintenance code.
 # Recheck parent identity to close death-before-prctl as well as death-after.
 if libc.prctl(PR_SET_PDEATHSIG,signal.SIGKILL,0,0,0) != 0 or os.getppid() != supervisor_pid:
  os._exit(125)
child = subprocess.Popen([sys.executable,'-m','x_collector.session_refresh',
    '--username',sys.argv[1]],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
    stderr=subprocess.DEVNULL,start_new_session=True,preexec_fn=bind_parent)
data = bytearray()
size = 0
timed_out = False
deadline = time.monotonic() + TIMEOUT_SECONDS
try:
 with selectors.DefaultSelector() as selector:
  selector.register(child.stdout,selectors.EVENT_READ)
  while selector.get_map():
   remaining = deadline - time.monotonic()
   if remaining <= 0:
    timed_out = True
    break
   for key,_ in selector.select(remaining):
    chunk = os.read(key.fd,1024)
    if not chunk:
     selector.unregister(key.fileobj)
     continue
    size += len(chunk)
    if size <= 1024:
     data.extend(chunk)
  if not timed_out:
   try:
    child.wait(timeout=max(0,deadline-time.monotonic()))
   except subprocess.TimeoutExpired:
    timed_out = True
finally:
 if timed_out or child.poll() is None:
  try:
   os.killpg(child.pid,signal.SIGKILL)
  except ProcessLookupError:
   pass
 child.wait()
 child.stdout.close()
if timed_out:
 print(json.dumps({'result':'timeout'}))
 sys.exit(3)
try:
 value = json.loads(data) if size <= 1024 else None
 if value not in ({'result':'updated'},{'result':'unchanged'},{'result':'refused'}):
  raise ValueError()
 if child.returncode not in (0,2) or (child.returncode == 2) != (value['result'] == 'refused'):
  raise ValueError()
except ValueError:
 print(json.dumps({'result':'unknown'}))
 sys.exit(3)
print(json.dumps(value))
sys.exit(child.returncode)
'''


def native_guard():
    path = guard_source()
    trusted(path)
    spec = importlib.util.spec_from_file_location('x_native_launch_guard', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def state_path(relative):
    require(isinstance(relative, str) and re.fullmatch(r'[A-Za-z0-9_./-]{1,200}', relative)
            and relative not in ('', '.') and str(Path(relative)) == relative
            and not Path(relative).is_absolute() and '..' not in Path(relative).parts, 'x-state-path')
    path = RUNTIME / relative
    for item in (path, *path.parents):
        info = item.lstat()
        require(not stat.S_ISLNK(info.st_mode) and info.st_uid in (0, 1000)
                and not info.st_mode & 0o022, 'x-state-custody')
    require(path.is_file() and path.stat().st_uid == 1000, 'x-state-custody')
    return path


def idle(path):
    """Only lease metadata is read. No auth, usage, posts, reset or migration writes."""
    connection = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=1)
    try:
        connection.execute('PRAGMA query_only=ON')
        connection.execute('PRAGMA trusted_schema=OFF')
        require(connection.execute('SELECT 1 FROM accounts LIMIT 1').fetchone() is not None,
                'x-empty-state')
        require(connection.execute('SELECT 1 FROM accounts WHERE busy IS NOT 0 OR lease_id IS NOT NULL '
            'OR lease_run_id IS NOT NULL OR lease_worker_id IS NOT NULL '
            'OR lease_acquired_at IS NOT NULL OR lease_expires_at IS NOT NULL LIMIT 1').fetchone() is None,
            'x-active-lease')
    except sqlite3.Error:
        raise Denied('x-state-schema') from None
    finally:
        connection.close()


class XModelHost(Host):
    """Compose's fallback PWD must be identical at qualification and cutover."""
    def command(self, argv, data=None):
        try:
            return subprocess.run(argv, input=data, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, timeout=180, check=True, cwd=self.c['project_directory'],
                env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/nonexistent',
                     'LC_ALL': 'C', 'COMPOSE_DISABLE_ENV_FILE': '1'}).stdout
        except subprocess.TimeoutExpired:
            raise Denied('host-command-timeout') from None
        except (subprocess.SubprocessError, OSError):
            raise failed_command(argv) from None


class XHost:
    def __init__(self, host, root):
        self.host, self.root = host, root

    def composition(self):
        config, checksum = load_x_config()
        return XModelHost({**self.host.c, **config}), checksum

    def configuration(self):
        return load_x_config()

    def compose_fingerprint(self):
        host, checksum = self.composition()
        return self.captured_fingerprint(host, checksum)

    @staticmethod
    def captured_fingerprint(host, checksum):
        require(set(host.model().get('services', {})) == {SERVICE}, 'x-model-scope')
        observed = host.compose_fingerprint()
        require(observed == host.c['baseline_model_sha256'], 'x-qualified-model-changed')
        require(load_x_config()[1] == checksum, 'x-component-config-changed')
        return digest({'configuration_sha256': checksum, 'compose_sha256': observed})

    def snapshot(self, complete=True):
        require(self.host.c['required_non_targets'].get(SERVICE) == CONTAINER, 'x-selector')
        snapshot, targets = self.host.snapshot(target_services=(SERVICE,), allow_missing_targets=not complete)
        require(len(targets) <= 1 and (not complete or len(targets) == 1), 'x-target-count')
        target = targets[0] if targets else None
        if target:
            require(target['name'] == '/' + CONTAINER and target['service'] == SERVICE, 'x-target-name')
        return snapshot, target

    def inspect(self, target):
        value = json.loads(self.host.docker('inspect', target['id']))
        require(isinstance(value, list) and len(value) == 1, 'x-inspect')
        value = value[0]
        labels = value['Config'].get('Labels') or {}
        require(value['Id'] == target['id'] and value['Image'] == target['image']
                and value['Name'] == '/' + CONTAINER
                and labels.get('com.docker.compose.service') == SERVICE
                and labels.get('com.docker.compose.project') == self.host.c['project'], 'x-inspect-binding')
        self.base_policy(value)
        return value

    @staticmethod
    def base_policy(value):
        config = value['Config']
        require(config.get('User') == '1000:1000' and config.get('WorkingDir') == '/app/apps/x-collector'
                and config.get('Entrypoint') == ['python', GUARD, 'container-exec']
                and config.get('Cmd') == ['python', '-m', 'x_collector'], 'x-runtime-role')
        mounts = value['Mounts']
        require(len(mounts) == 3 and all(m.get('Type') == 'bind' for m in mounts)
                and {(m.get('Source'), m.get('Destination'), m.get('RW')) for m in mounts} == MOUNTS,
                'x-runtime-mounts')
        # Values stay private; the journal contains only this complete runtime fingerprint.
        return WorkerHost.cohort_policy_v1(value)

    @staticmethod
    def policy(value, model, networks):
        """Pure initial qualification, usable before x-component.conf exists."""
        return digest({'runtime': XHost.base_policy(value), 'networks': capsule(value, model, networks)})

    def runtime_policy(self, value):
        model = self.composition()[0].model()
        name = network_name(model)
        records = json.loads(self.host.docker('network', 'inspect', name))
        require(isinstance(records, list) and len(records) == 1, 'x-network-inspect')
        return self.policy(value, model, {name: records[0]})

    def image_environment(self, image):
        require(isinstance(image, str) and re.fullmatch(DIGEST, image), 'x-image-environment')
        raw = self.host.docker('image', 'inspect', '--format', '{{json .Config.Env}}', image)
        return image_environment_digest(json.loads(raw))

    def database(self, value):
        values = [v.split('=', 1)[1] for v in value['Config'].get('Env', [])
                  if v.startswith('X_COLLECTOR_SCWEET_DB_PATH=')]
        require(len(values) == 1 and values[0].startswith('/var/lib/social-monitor-x/'), 'x-db-setting')
        relative = values[0][len('/var/lib/social-monitor-x/'):]
        path = state_path(relative)
        info = path.stat()
        return {'relative': relative, 'device': info.st_dev, 'inode': info.st_ino}

    def roots(self, value):
        host, _ = self.composition()
        roots = host.c['compose_files']
        files = (value['Config'].get('Labels') or {}).get('com.docker.compose.project.config_files', '').split(',')
        if tuple(files) == x_config.LEGACY_ROOTS:
            require(value['Id'] == x_config.INITIAL_CONTAINER and value['Image'] == x_config.INITIAL_IMAGE
                    and value['Config']['Labels'].get('com.docker.compose.config-hash') == x_config.INITIAL_CONFIG_HASH
                    and self.runtime_policy(value) == host.c['initial_runtime_sha256'], 'x-legacy-owner-binding')
            return
        require(files[:len(roots)] == roots and len(files) == len(roots) + 1, 'x-compose-roots')
        if len(files) > len(roots):
            path = Path(files[-1])
            require(path.parent == self.root / 'overrides'
                    and re.fullmatch(KEY + r'(?:-rollback)?\.json', path.name), 'x-overlay-root')
            model = read_json(trusted(path))
            require(model == {'services': {SERVICE: {'image': value['Image']}}}, 'x-overlay-scope')

    def created_after(self, value, intent_ns):
        created = datetime.fromisoformat(value['Created'].replace('Z', '+00:00')).timestamp()
        require(created >= intent_ns / 1_000_000_000, 'x-recreation-time')
        self.roots(value)

    def model_matches(self, value, key):
        path = self.root / 'overrides' / (key + '-validation.json')
        atomic(path, {'services': {SERVICE: {'image': value['Image']}}})
        host, _ = self.composition()
        output = host.command(host.compose(path) + ['--profile', '*', 'config', '--hash', SERVICE])
        parts = output.decode().strip().split()
        require(len(parts) == 2 and parts[0] == SERVICE and re.fullmatch(r'[0-9a-f]{64}', parts[1])
                and value['Config']['Labels'].get('com.docker.compose.config-hash') == parts[1], 'x-runtime-model')

    def configured_restart(self):
        value = self.composition()[0].model()['services'][SERVICE].get('restart', 'no')
        require(isinstance(value, str), 'x-restart-policy')
        name, separator, count = value.partition(':')
        require(name in ('no', 'always', 'unless-stopped', 'on-failure')
                and (not separator or name == 'on-failure' and count.isdigit()), 'x-restart-policy')
        return {'Name': name, 'MaximumRetryCount': int(count) if separator else 0}

    @contextmanager
    def ownership(self, database=None, exclusive=False):
        # Native helpers must never interpret caller-controlled test-mode environment.
        require(not any(k.startswith('SOCIAL_MONITOR_') and ('TEST_MODE' in k or 'TEST_ROOT' in k)
                        for k in os.environ), 'x-test-environment')
        guard, fd, run_fd = native_guard(), None, None
        try:
            fd = guard.lock(LAUNCH, exclusive=exclusive, nonblocking=True)
            require(guard.phase(LAUNCH) == 'allowed', 'x-launch-held')
            if database:
                path = state_path(database['relative'])
                require((path.stat().st_dev, path.stat().st_ino) == (database['device'], database['inode']),
                        'x-db-identity')
                lock = Path(str(path) + '.social-monitor-run.lock')
                run_fd = os.open(lock, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
                before, named = os.fstat(run_fd), lock.lstat()
                require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_uid == 1000
                        and not before.st_mode & 0o022
                        and (before.st_dev, before.st_ino) == (named.st_dev, named.st_ino), 'x-run-lock-custody')
                fcntl.flock(run_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                idle(path)
            yield lambda: fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            if database:
                require((path.stat().st_dev, path.stat().st_ino) == (database['device'], database['inode'])
                        and (lock.lstat().st_dev, lock.lstat().st_ino) == (before.st_dev, before.st_ino),
                        'x-state-changed')
        except (OSError, guard.Denied):
            raise Denied('x-ownership-unavailable') from None
        finally:
            if run_fd is not None:
                os.close(run_fd)
            if fd is not None:
                os.close(fd)

    def create(self, image, override, compose_hash):
        atomic(override, {'services': {SERVICE: {'image': image}}}, immutable=True)
        host, checksum = self.composition()
        before, after = host.model(), host.model(override)
        require(SERVICE in before['services'] and after['services'][SERVICE].get('image') == image,
                'x-compose-missing')
        after['services'][SERVICE].pop('image', None)
        original = before['services'][SERVICE].pop('image', None)
        require(before == after and self.captured_fingerprint(host, checksum) == compose_hash,
                'x-compose-scope')
        require(original is not None, 'x-compose-image')
        host.command(host.compose(override) +
                          ['up', '--no-start', '--force-recreate', '--no-deps', '--no-build', '--pull', 'never', SERVICE])

    def term(self, target, value, restart_policy, before_signal):
        require(isinstance(restart_policy, dict) and set(restart_policy) == {'Name', 'MaximumRetryCount'}
                and restart_policy['Name'] in ('no', 'always', 'unless-stopped', 'on-failure')
                and type(restart_policy['MaximumRetryCount']) is int
                and restart_policy['MaximumRetryCount'] >= 0, 'worker-restart-policy')
        policy = dict(restart_policy)
        preparing_restart = False
        try:
            require(WorkerHost(self.host).signal_ready(value), 'x-graceful-signal-unavailable')
            preparing_restart = True
            self.host.docker('update', '--restart=no', target['id'])
            current = self.inspect(target)
            require(current['State']['Running'] and current['State']['StartedAt'] == value['State']['StartedAt']
                    and current['RestartCount'] == value['RestartCount']
                    and WorkerHost(self.host).signal_ready(current), 'x-stop-process-changed')
            before_signal()
            self.host.docker('kill', '--signal', 'SIGTERM', target['id'])
        except Exception:
            if preparing_restart or value['HostConfig']['RestartPolicy'] != policy:
                self.restore_restart(target['id'], policy)
            raise

    def restore_restart(self, target_id, policy):
        require(isinstance(target_id, str) and re.fullmatch(r'[0-9a-f]{64}', target_id),
                'x-stop-target-drift')
        records = json.loads(self.host.docker('inspect', target_id))
        require(isinstance(records, list) and len(records) == 1
                and records[0].get('Id') == target_id, 'x-stop-target-drift')
        self.inspect({'id': target_id, 'image': records[0]['Image']})
        WorkerHost(self.host).restart(target_id, policy)

    def restart_policy(self, target, policy):
        WorkerHost(self.host).restart(target['id'], policy)

    def ready(self, target, image):
        if not target or not target['running'] or target['image'] != image:
            return False
        self.inspect(target)
        # Fixed localhost CheckHealth RPC only; no factory, collection or authentication.
        try:
            raw = self.host.command(self.guarded(target, ['python', '-c', PROBE]))
            return json.loads(raw) == {'ready': True}
        except (Denied, ValueError):
            return False

    @staticmethod
    def guarded(target, command):
        return ['/opt/social-monitor-release-python/bin/python3', '-I', '-B',
                '/opt/social-monitor-release/x-launch-guard.py', 'run', '/usr/bin/docker', 'exec',
                '--user', '1000:1000', '--workdir', '/app/apps/x-collector', target['id'],
                'python', GUARD, 'container-exec', *command]

    def refresh(self, target, username):
        require(re.fullmatch(r'[A-Za-z0-9_]{1,15}', username), 'x-refresh-handle')
        argv = self.guarded(target, ['python', '-c', REFRESH_SUPERVISOR, username])
        # The foreground native guard owns the lock until Docker exec exits. Do not
        # kill that owner on a transport observation deadline; the CLI bounds its HTTP.
        with subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}) as child:
            data, size = bytearray(), 0
            while chunk := child.stdout.read(1024):
                size += len(chunk)
                if size <= 1024:
                    data.extend(chunk)
            status = child.wait()
        require(size <= 1024, 'x-refresh-unknown')
        try:
            value = json.loads(data)
        except ValueError:
            raise Denied('x-refresh-unknown') from None
        require(not (status == 3 and value == {'result': 'timeout'}), 'x-refresh-timeout')
        require(status in (0, 2), 'x-refresh-unknown')
        require(value in ({'result': 'updated'}, {'result': 'unchanged'}, {'result': 'refused'})
                and (status == 2) == (value['result'] == 'refused'), 'x-refresh-unknown')
        return value['result']
