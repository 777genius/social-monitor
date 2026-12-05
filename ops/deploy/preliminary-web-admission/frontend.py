"""Normal, bounded frontend-only Compose recreation and safe observations."""
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import stat
import signal

from admission import require

ASSETS = ('/usr/share/nginx/public', '/usr/share/nginx/admin', '/run/bootstrap/verify-static-release.sh')
CORE = '/etc/social-monitor/release/components.conf'


def sha(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def runtime_digest(value):
    settings = copy.deepcopy(value['Config'])
    settings.pop('Hostname', None)
    if settings.get('Labels') is not None:
        # Compose records the replaced container ID, not a runtime setting.
        settings['Labels'].pop('com.docker.compose.replace', None)
    host = copy.deepcopy(value['HostConfig'])
    for field in ('Binds',):
        if host.get(field) is not None:
            host[field] = sorted(host[field])
    if host.get('Mounts') is not None:
        host['Mounts'] = sorted(host['Mounts'], key=lambda m: m['Target'])
    return sha({'config': settings, 'host': host,
                'mounts': sorted(value['Mounts'], key=lambda m: m['Destination'])})


def observation(value):
    labels = value['Config'].get('Labels') or {}
    state = value['State']
    roots = {}
    for target in ASSETS:
        selected = [m for m in value['Mounts'] if m['Destination'] == target]
        require(len(selected) == 1 and selected[0]['RW'] is False, 'frontend-assets-binding')
        roots[target] = selected[0]['Source']
    return {'id': value['Id'], 'image': value['Image'], 'pid': state['Pid'],
            'startedAt': state['StartedAt'], 'running': state['Running'],
            'restarting': state.get('Restarting', False), 'status': state['Status'],
            'restartCount': value['RestartCount'], 'runtimeSha256': runtime_digest(value),
            'assetRoots': roots, 'composeFiles': labels.get('com.docker.compose.project.config_files', '').split(','),
            'composeConfigHash': labels.get('com.docker.compose.config-hash')}


def read_frontend(manifest, run):
    values = json.loads(run(['docker', 'inspect', manifest['container']]))
    require(isinstance(values, list) and len(values) == 1, 'frontend-inspect-count')
    return values[0]


def check_baseline(actual, expected, same_process=False):
    fields = ('image', 'runtimeSha256', 'assetRoots', 'composeFiles', 'composeConfigHash')
    require(all(actual[k] == expected[k] for k in fields), 'frontend-baseline-changed')
    require(actual['running'] is True and actual['restarting'] is False
            and actual['status'] == 'running' and actual['pid'] > 0, 'frontend-not-running-terminal')
    if same_process:
        require(actual == expected, 'frontend-process-changed')


def compose_prefix(manifest, current, run):
    from install import private_ancestry
    core_path = Path(CORE)
    private_ancestry(core_path.parent)
    core = json.loads(core_path.read_bytes())
    require(hashlib.sha256(core_path.read_bytes()).hexdigest() == manifest['componentsSha256'], 'components-changed')
    require(core['project'] == 'platform-social-monitor', 'compose-project')
    files = current['composeFiles']
    base = core['compose_files']
    require(files[:len(base)] == base and len(base) <= len(files) <= len(base) + 1, 'compose-effective-roots')
    for path in files:
        private_ancestry(Path(path).parent)
        info = Path(path).lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and not info.st_mode & 0o022
                and not Path(path).is_symlink(), 'compose-file-custody')
    args = ['docker', 'compose', '--project-name', core['project'], '--project-directory', core['project_directory']]
    for path in core['env_files']:
        args += ['--env-file', path]
    for path in files:
        args += ['-f', path]
    hashed = run(args + ['--profile', '*', 'config', '--hash', 'frontend']).decode().strip().split()
    require(hashed == ['frontend', current['composeConfigHash']], 'frontend-compose-model-changed')
    return args


def process_start(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[19]
    except (FileNotFoundError, ProcessLookupError):
        return None


def stop_owned_issuer(child):
    try:
        # docker may wait on its Compose plugin; terminate only this owned session.
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            child.communicate(timeout=10)
        except (subprocess.TimeoutExpired, KeyboardInterrupt, InterruptedError):
            for pipe in (child.stdout, child.stderr):
                if pipe is not None:
                    pipe.close()
    finally:
        # Keep the caller's release flock held until the owned issuer really
        # exits. A cleanup observation timeout is not process termination.
        while child.returncode is None:
            try:
                child.wait(timeout=10)
            except (subprocess.TimeoutExpired, KeyboardInterrupt, InterruptedError):
                continue


def force_once(manifest, output, prefix, before, phase='activate'):
    from install import COMMAND_ENV, exclusive
    # Intent is durable before Docker is contacted. There is exactly one issuer.
    intent = {'phase': phase, 'before': before, 'image': manifest['frontend']['image']}
    exclusive(output / f'{phase}-intent.json', (json.dumps(intent) + '\n').encode())
    args = prefix + ['--profile', '*', 'up', '-d', '--force-recreate', '--no-deps', '--no-build', '--pull', 'never', 'frontend']
    child = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             env=COMMAND_ENV, start_new_session=True)
    record_failed = False
    try:
        exclusive(output / f'{phase}-issuer.json', json.dumps({'pid': child.pid, 'pgid': child.pid, 'startTicks': process_start(child.pid)}).encode())
    except BaseException:
        # Even evidence I/O failure must retain the lock until this issuer exits.
        record_failed = True
    timed_out = False
    interrupted = False
    try:
        child.communicate(timeout=90)
    except subprocess.TimeoutExpired:
        timed_out = True
        stop_owned_issuer(child)
    except BaseException:
        interrupted = True
        stop_owned_issuer(child)
    result = {'issuerTerminal': True, 'timedOut': timed_out, 'interrupted': interrupted, 'exitCode': child.returncode,
              'effectKnownSuccessful': not timed_out and not interrupted and child.returncode == 0}
    exclusive(output / f'{phase}-issuer-terminal.json', (json.dumps(result) + '\n').encode())
    require(not record_failed, 'frontend-recreate-evidence-unavailable-reconcile-only')
    require(result['effectKnownSuccessful'], 'frontend-recreate-unknown-reconcile-only')
    return result
