"""Install a reviewed current-slot image pin cascade under the native lock.

This changes only the current-slot image and its dependent source pins. The
caller must separately verify CI provenance, review and load the image first.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import uuid

import prepare

MACHINE = 'b28fc7b17042414386eb9b114046e50c'
STATE = Path('/var/lib/platform/social-monitor/collection')
FENCE = Path('/usr/local/sbin/social-monitor-posts-generation-fence')
FENCE_SHA = 'a1c49b8fe3e3daf4de49be4ca9d8dcae6beaa3f202b87a03343680f25960b8f2'
CHANGED = ('bootstrap', 'admission', 'router', 'physical', 'stage')
OWNER_UID = 0
SAFE_ENV = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C', 'LC_ALL': 'C'}


def need(value, reason):
    if not value:
        raise ValueError(reason)


def safe_ancestors(path):
    for parent in path.parents:
        info = parent.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid == OWNER_UID and not info.st_mode & 0o022,
             'unsafe ancestor: ' + str(parent))


def existing(path, mode, allow_empty=False):
    safe_ancestors(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(fd)
        need(stat.S_ISREG(before.st_mode) and before.st_uid == OWNER_UID and before.st_nlink == 1
             and stat.S_IMODE(before.st_mode) == mode and (allow_empty or before.st_size > 0)
             and before.st_size <= 2_000_000,
             'unsafe file: ' + str(path))
        data = bytearray()
        while len(data) < before.st_size:
            block = os.read(fd, min(65536, before.st_size - len(data)))
            need(bool(block), 'short file: ' + str(path))
            data.extend(block)
        after, named = os.fstat(fd), path.lstat()
        identity = lambda value: (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
        need(identity(before) == identity(after) == identity(named), 'file changed: ' + str(path))
        return bytes(data)
    finally:
        os.close(fd)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create(path, data, mode):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb', closefd=False) as out:
            out.write(data)
            out.flush()
            os.fsync(fd)
    finally:
        os.close(fd)


def native_admission():
    result = subprocess.run([str(FENCE), 'admit'], check=True, capture_output=True,
                            text=True, timeout=300, pass_fds=(9,), env=SAFE_ENV)
    need(result.stdout.strip() == 'social_monitor_collection_v2', 'native admission refused')


def image_ready(image, source, run_id):
    result = subprocess.run(['docker', 'image', 'inspect', 'sha256:' + image], check=True,
                            capture_output=True, text=True, timeout=30, env=SAFE_ENV)
    value = json.loads(result.stdout)
    need(type(value) is list and len(value) == 1, 'candidate image inspection failed')
    item = value[0]
    labels = item.get('Config', {}).get('Labels', {}) or {}
    descriptor = item.get('Descriptor', {}) or {}
    rootfs = item.get('RootFS', {}) or {}
    layers = rootfs.get('Layers', [])
    need(item.get('Id') == 'sha256:' + image and item.get('Os') == 'linux'
         and item.get('Architecture') == 'amd64'
         and descriptor.get('digest') == 'sha256:' + image
         and descriptor.get('mediaType') == 'application/vnd.oci.image.manifest.v1+json'
         and rootfs.get('Type') == 'layers' and type(layers) is list and bool(layers)
         and all(isinstance(layer, str) and re.fullmatch(r'sha256:[0-9a-f]{64}', layer) for layer in layers)
         and labels.get('org.opencontainers.image.revision') == source
         and labels.get('social-monitor.ci-run-id') == run_id, 'candidate image identity mismatch')


def interrupted(signum, _frame):
    raise RuntimeError('current-slot installation interrupted by signal ' + str(signum))


def assert_host():
    need(os.geteuid() == 0 and Path('/etc/machine-id').read_text().strip() == MACHINE,
         'fixed production root required')


def acquire_lock():
    lock = STATE / '.posts-once.lock'
    existing(lock, 0o600, allow_empty=True)
    fd = os.open(lock, os.O_RDWR | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if fd != 9:
            os.dup2(fd, 9)
            os.close(fd)
            fd = 9
        os.set_inheritable(fd, True)
        need(os.fstat(fd).st_ino == lock.lstat().st_ino and os.fstat(fd).st_dev == lock.lstat().st_dev,
             'native lock changed')
        return fd
    except BaseException:
        os.close(fd)
        raise


def no_unresolved_release():
    for backup in STATE.glob('posts-current-slot-release-*'):
        info = backup.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid == OWNER_UID
             and stat.S_IMODE(info.st_mode) == 0o700 and not backup.is_symlink(), 'unsafe release record')
        terminal = [name for name in ('installed', 'rolled-back') if os.path.lexists(backup / name)]
        need(bool(terminal), 'previous current-slot release requires recovery')
        for name in terminal:
            expected = b'current-slot release installed\n' if name == 'installed' else b'current-slot release rolled back\n'
            need(existing(backup / name, 0o600) == expected, 'release terminal changed')


def install(image, source, run_id):
    assert_host()
    need(re.fullmatch(r'[0-9a-f]{64}', image) and re.fullmatch(r'[0-9a-f]{40}', source)
         and re.fullmatch(r'[1-9][0-9]{0,19}', run_id), 'invalid candidate identity')
    need(prepare.digest(existing(FENCE, 0o755)) == FENCE_SHA, 'native fence changed')
    image_ready(image, source, run_id)
    fd = acquire_lock()
    try:
        no_unresolved_release()
        native_admission()
        before = {name: existing(Path(path), mode) for name, (path, mode, _) in prepare.PREIMAGES.items()}
        after = prepare.render(before, image)
        backup = STATE / ('posts-current-slot-release-' + str(uuid.uuid4()))
        backup.mkdir(mode=0o700)
        manifest = {'version': 1, 'image': image, 'source': source, 'ci_run_id': run_id,
                    'before': {key: prepare.digest(value) for key, value in before.items()},
                    'after': {key: prepare.digest(value) for key, value in after.items()}}
        create(backup / 'manifest.json', (json.dumps(manifest, sort_keys=True) + '\n').encode(), 0o600)
        for name in CHANGED:
            create(backup / (name + '.before'), before[name], 0o600)
        sync_dir(backup)
        sync_dir(STATE)
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(sig, interrupted)
        staged, published = {}, []
        try:
            for name in CHANGED:
                target, mode, _ = prepare.PREIMAGES[name]
                path = Path(target)
                pending = path.parent / ('.posts-slot-' + backup.name + '-' + name)
                create(pending, after[name], mode)
                staged[name] = pending
            for directory in {path.parent for path in staged.values()}:
                sync_dir(directory)
            for name, (target, mode, _) in prepare.PREIMAGES.items():
                need(existing(Path(target), mode) == before[name], 'source changed before publication: ' + name)
            for name in CHANGED:
                target, mode, _ = prepare.PREIMAGES[name]
                path = Path(target)
                need(existing(path, mode) == before[name], 'source changed during publication: ' + name)
                os.replace(staged[name], path)
                published.append(name)
                sync_dir(path.parent)
            for name, (path, mode, _) in prepare.PREIMAGES.items():
                need(existing(Path(path), mode) == after[name], 'installed pin changed: ' + name)
            image_ready(image, source, run_id)
            native_admission()
            create(backup / 'installed', b'current-slot release installed\n', 0o600)
            sync_dir(backup)
        except BaseException:
            for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
                signal.signal(sig, signal.SIG_IGN)
            if os.path.lexists(backup / 'installed'):
                (backup / 'installed').unlink()
                sync_dir(backup)
            for name in reversed(published):
                target, mode, _ = prepare.PREIMAGES[name]
                path = Path(target)
                need(existing(path, mode) == after[name], 'rollback current pin changed: ' + name)
                restore = path.parent / ('.posts-slot-restore-' + backup.name + '-' + name)
                create(restore, before[name], mode)
                os.replace(restore, path)
                sync_dir(path.parent)
            for name, (path, mode, _) in prepare.PREIMAGES.items():
                need(existing(Path(path), mode) == before[name], 'rollback uncertain: ' + name)
            native_admission()
            create(backup / 'rolled-back', b'current-slot release rolled back\n', 0o600)
            sync_dir(backup)
            raise
        finally:
            for pending in staged.values():
                if os.path.lexists(pending):
                    pending.unlink()
        print(json.dumps({'status': 'installed', 'image': image, 'source': source,
                          'ci_run_id': run_id, 'backup': str(backup)}))
    finally:
        os.close(fd)


def recovery_quiescent():
    state = subprocess.run(['systemctl', 'show', 'social-monitor-posts-auto-current.service',
                            '--property=ActiveState,SubState,Job'], check=True, capture_output=True,
                           text=True, timeout=15, env=SAFE_ENV)
    fields = dict(line.split('=', 1) for line in state.stdout.splitlines())
    need(fields.get('ActiveState') == 'inactive' and fields.get('SubState') == 'dead'
         and fields.get('Job') in ('', '0'), 'current-slot service is not quiescent')
    sql = ("SELECT CASE WHEN (SELECT system_identifier::text FROM pg_control_system())='7688442011877063482' "
           "AND EXISTS (SELECT 1 FROM pg_database WHERE datname='social_monitor' AND oid=21368) "
           "AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname='social_monitor_collection_v2' "
           "AND oid=463883 AND NOT rolcanlogin AND rolvaliduntil<=now()) AND NOT EXISTS "
           "(SELECT 1 FROM pg_stat_activity WHERE usename='social_monitor_collection_v2' OR usesysid=463883) "
           "THEN 'closed' ELSE 'unsafe' END")
    result = subprocess.run(['runuser', '-u', 'postgres', '--', 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
                             '-At', '-d', 'postgres', '-c', sql], check=True, capture_output=True,
                            text=True, timeout=15, env=SAFE_ENV)
    need(result.stdout.strip() == 'closed', 'collection role is not closed')
    containers = subprocess.run(['docker', 'container', 'ls', '-a', '--filter', 'name=^/social-posts-',
                                 '--format', '{{.Names}}'], check=True, capture_output=True, text=True, timeout=15, env=SAFE_ENV)
    need(not containers.stdout.strip(), 'collection container remains')


def recover(backup):
    """Restore an interrupted release; never opens a collection role."""
    assert_host()
    backup = Path(backup)
    need(backup.parent == STATE and re.fullmatch(
        r'posts-current-slot-release-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', backup.name),
         'invalid release record path')
    info = backup.lstat()
    need(stat.S_ISDIR(info.st_mode) and info.st_uid == OWNER_UID and stat.S_IMODE(info.st_mode) == 0o700
         and not backup.is_symlink(), 'unsafe release record')
    need(prepare.digest(existing(FENCE, 0o755)) == FENCE_SHA, 'native fence changed')
    def unique(pairs):
        value = dict(pairs)
        need(len(value) == len(pairs), 'duplicate release record field')
        return value
    manifest = json.loads(existing(backup / 'manifest.json', 0o600), object_pairs_hook=unique)
    need(type(manifest) is dict and set(manifest) == {'version', 'image', 'source', 'ci_run_id', 'before', 'after'}
         and type(manifest['version']) is int and manifest['version'] == 1 and isinstance(manifest['image'], str)
         and re.fullmatch(r'[0-9a-f]{64}', manifest['image']) and isinstance(manifest['source'], str)
         and re.fullmatch(r'[0-9a-f]{40}', manifest['source']) and isinstance(manifest['ci_run_id'], str)
         and re.fullmatch(r'[1-9][0-9]{0,19}', manifest['ci_run_id']), 'release record invalid')
    fd = acquire_lock()
    try:
        recovery_quiescent()
        before = {name: existing(backup / (name + '.before'), 0o600) for name in CHANGED}
        policy_path, policy_mode, _ = prepare.PREIMAGES['policy']
        before['policy'] = existing(Path(policy_path), policy_mode)
        after = prepare.render(before, manifest['image'])
        need(manifest['before'] == {key: prepare.digest(value) for key, value in before.items()}
             and manifest['after'] == {key: prepare.digest(value) for key, value in after.items()}, 'release record changed')
        for name, (target, mode, _) in prepare.PREIMAGES.items():
            current = existing(Path(target), mode)
            need(current in (before[name], after[name]), 'unrecognized live pin: ' + name)
        for name in reversed(CHANGED):
            target, mode, _ = prepare.PREIMAGES[name]
            path = Path(target)
            if existing(path, mode) != before[name]:
                restore = path.parent / ('.posts-slot-restore-' + backup.name + '-' + name)
                if os.path.lexists(restore):
                    need(existing(restore, mode) == before[name], 'restore staging changed')
                else:
                    create(restore, before[name], mode)
                os.replace(restore, path)
                sync_dir(path.parent)
        for name in CHANGED:
            target, mode, _ = prepare.PREIMAGES[name]
            path = Path(target)
            need(existing(path, mode) == before[name], 'rollback uncertain: ' + name)
            pending = path.parent / ('.posts-slot-' + backup.name + '-' + name)
            if os.path.lexists(pending):
                need(existing(pending, mode) == after[name], 'install staging changed')
                pending.unlink()
                sync_dir(path.parent)
            restore = path.parent / ('.posts-slot-restore-' + backup.name + '-' + name)
            if os.path.lexists(restore):
                need(existing(restore, mode) == before[name], 'restore staging changed')
                restore.unlink()
                sync_dir(path.parent)
        native_admission()
        if not os.path.lexists(backup / 'rolled-back'):
            create(backup / 'rolled-back', b'current-slot release rolled back\n', 0o600)
            sync_dir(backup)
        else:
            need(existing(backup / 'rolled-back', 0o600) == b'current-slot release rolled back\n', 'rollback marker changed')
        print(json.dumps({'status': 'rolled-back', 'backup': str(backup)}))
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        if len(sys.argv) == 3 and sys.argv[1] == 'recover':
            recover(sys.argv[2])
        else:
            need(len(sys.argv) == 4, 'expected image digest, source SHA and CI run ID')
            install(*sys.argv[1:])
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        print('current-slot installation refused: ' + str(error), file=sys.stderr)
        raise SystemExit(78)
