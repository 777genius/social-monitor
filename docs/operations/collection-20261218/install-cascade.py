#!/usr/bin/env python3
"""Exact guarded host-source transition; no provider or database writes.

A fixed, independently verified nine-file bundle is installed under the native
collection lock. All prior bytes and a durable transaction marker are retained.
Interrupted Python operations roll back; power loss can require operator recovery.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import uuid

MACHINE = 'b28fc7b17042414386eb9b114046e50c'
STATE = Path('/var/lib/platform/social-monitor/collection')
FENCE = '/usr/local/sbin/social-monitor-posts-generation-fence'
ALLOWED = {
    '/usr/local/sbin/social-monitor-posts-provider-policy.sh': (0o755, '1d86ed8fbe0e296fdc5fd5c3cf00df57c2864ffd845c6df0695424baf1340359', '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43'),
    '/usr/local/lib/social-monitor/collector-coordination/coordinator.py': (0o644, '84d1b0ccb57a85e118e9ecb9de6aff987e794042c2916a54da5a2eacd3d2a172', '85bf0a1448325b11ae42eef92d281f225852a686146e5c3b301109e38fac1e15'),
    '/usr/local/lib/social-monitor/collector-coordination/records.py': (0o644, '9998b2ef378ce3f6ba3b1b3a78e9e51869fe8587bd6aa8fa2898fb8179bc4645', '89af8a480201b62c03fd1c29715b03f0b013317b6f470b50a91e714356a1ebb0'),
    '/usr/local/lib/social-monitor/collector-coordination/terminal_evidence.py': (0o644, '88dd35da59031823caa28cb36ece6d3c478e76133a7d5ac12bc837d4c17c67dc', '91f720d4b3ef95cefe2cd8373bc460376a51cb1d77c37b87042d3879f2bd9f2e'),
    '/usr/local/lib/social-monitor/collector-coordination/coordinator-hook.sh': (0o644, 'e8b2770cc7deefb63943e71024585181a5305bbb851b17b821842b508e1e8d5f', 'ac21fb24cd8b264ce40b02d7948f423ccb4d38c615d582994169367c75ec249f'),
    '/var/lib/platform/social-monitor/tg-extra/run-channels.sh': (0o755, '528d5c10e7bbf926cf9616c607287ba2328a916927200a5f4c629c7383545936', 'ce7ba90510f81e72afcb22512145c2c0cf05a481fc3af57b5a4b761e4f880f4b'),
    '/usr/local/sbin/social-monitor-posts-once': (0o755, '1ae675b99b97501800340cbd082ef319b75fd87f1764c69dc0f7815dd57ad000', 'e126a0f3066bae9b7ee95d803e3b2d39b32ee9c973f47594d96aff2451c9af61'),
    '/usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py': (0o644, '59f53ab035d36508a18f131d2801c263ca6a21a7ec521ca97c1c743b0e2c7b57', '2c32f8025c2f9c9100abe6e92902c7ef048c3c8247e762ea7e85cca5e8ba18c0'),
    '/usr/local/sbin/social-monitor-posts-current-authority-stage': (0o755, '2378f2b9a8a731ba9779787320908fca752298fdb0d3f2886ee87d7ba185dddc', '44e89f6ea60fe099d73a0d1ceb33d484e3348fa3a5dae88ab3c21f1fae2c0381'),
}


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def read_protected(path, mode, owner=0, maximum=200000):
    for parent in path.parents:
        st = parent.lstat()
        need(stat.S_ISDIR(st.st_mode) and st.st_uid in (0, owner) and not st.st_mode & 0o022,
             'unsafe source ancestor')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        need(stat.S_ISREG(st.st_mode) and st.st_uid == owner and st.st_nlink == 1
             and stat.S_IMODE(st.st_mode) == mode and 0 < st.st_size <= maximum,
             'unsafe source file')
        raw = bytearray()
        while len(raw) < st.st_size:
            block = os.read(fd, min(65536, st.st_size - len(raw)))
            need(bool(block), 'short source read')
            raw.extend(block)
        end = os.fstat(fd)
        path_stat = path.lstat()
        ident = lambda s: (s.st_dev, s.st_ino, s.st_mode, s.st_uid, s.st_nlink,
                           s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        need(ident(st) == ident(end) == ident(path_stat), 'source changed during read')
        return bytes(raw)
    finally:
        os.close(fd)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create(path, raw, mode):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(fd)
    except BaseException:
        opened = os.fstat(fd)
        try:
            current = path.lstat()
            if (opened.st_dev, opened.st_ino) == (current.st_dev, current.st_ino):
                path.unlink()
                sync_dir(path.parent)
        except FileNotFoundError:
            pass
        raise
    finally:
        os.close(fd)


def install(files, backup, observe, *, owner=0):
    """Install reviewed bytes; ``files`` contains (path, mode, before, after)."""
    originals = {}
    for path, mode, before, after in files:
        raw = read_protected(path, mode, owner)
        need(digest(raw) == before and digest(after) != before, 'preimage mismatch')
        originals[path] = raw
    observe()
    backup.mkdir(mode=0o700)
    sync_dir(backup.parent)
    marker = backup / 'IN_PROGRESS'
    manifest = [{'path': str(path), 'mode': mode, 'before': before, 'after': digest(after)}
                for path, mode, before, after in files]
    create(backup / 'manifest.json', (json.dumps(manifest, sort_keys=True) + '\n').encode(), 0o600)
    create(marker, b'cascade-v1\n', 0o600)
    sync_dir(backup)
    staged = {}
    published = []
    try:
        for index, (path, mode, _, after) in enumerate(files):
            create(backup / f'{index}.before', originals[path], 0o600)
            pending = path.parent / ('.social-recovery-' + backup.name + f'-{index}')
            create(pending, after, mode)
            pending_stat = pending.lstat()
            staged[path] = (pending, (pending_stat.st_dev, pending_stat.st_ino))
        sync_dir(backup)
        observe()
        for path, mode, before, _ in files:
            need(digest(read_protected(path, mode, owner)) == before, 'source drift before publish')
        for path, mode, _, after in files:
            # Record the path before replace so a caught interruption is rolled back.
            published.append((path, mode))
            pending, identity = staged[path]
            pending_stat = pending.lstat()
            need((pending_stat.st_dev, pending_stat.st_ino) == identity, 'staged source replaced')
            os.replace(pending, path)
            sync_dir(path.parent)
            need(digest(read_protected(path, mode, owner)) == digest(after), 'published hash mismatch')
        for path, mode, _, after in files:
            need(digest(read_protected(path, mode, owner)) == digest(after), 'final source drift')
        observe()
        create(backup / 'COMMITTED', b'cascade-v1\n', 0o600)
        sync_dir(backup)
        marker.unlink()
        sync_dir(backup)
    except BaseException:
        if not os.path.lexists(marker):
            create(marker, b'cascade-v1\n', 0o600)
            sync_dir(backup)
        committed = backup / 'COMMITTED'
        if os.path.lexists(committed):
            committed.unlink()
            sync_dir(backup)
        for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(signum, signal.SIG_IGN)
        for index, (path, mode) in enumerate(reversed(published)):
            rollback = path.parent / ('.social-rollback-' + backup.name + f'-{index}')
            create(rollback, originals[path], mode)
            os.replace(rollback, path)
            sync_dir(path.parent)
        for path, mode, before, _ in files:
            need(digest(read_protected(path, mode, owner)) == before, 'rollback uncertain')
        observe()
        create(backup / 'ROLLED_BACK', b'cascade-v1\n', 0o600)
        sync_dir(backup)
        marker.unlink()
        sync_dir(backup)
        raise
    finally:
        for pending, identity in staged.values():
            if os.path.lexists(pending):
                current = pending.lstat()
                need((current.st_dev, current.st_ino) == identity, 'staged cleanup uncertain')
                pending.unlink()
                sync_dir(pending.parent)



def rollback_interrupted(backup, files, observe, *, owner=0):
    """Restore exact preimages after a process or power interruption.

    Caller owns the native lock. Every current file must match a known pre- or
    postimage, and every required backup must be verified before any replace.
    """
    need(read_protected(backup / 'IN_PROGRESS', 0o600, owner) == b'cascade-v1\n',
         'recovery marker mismatch')
    expected = [{'path': str(path), 'mode': mode, 'before': before, 'after': digest(after)}
                for path, mode, before, after in files]
    manifest = json.loads(read_protected(backup / 'manifest.json', 0o600, owner),
                          object_pairs_hook=unique)
    need(manifest == expected, 'recovery manifest mismatch')
    originals = {}
    changed = []
    for index, (path, mode, before, after) in enumerate(files):
        current = digest(read_protected(path, mode, owner))
        need(current in (before, digest(after)), 'recovery source unknown')
        if current != before:
            saved = read_protected(backup / f'{index}.before', 0o600, owner)
            need(digest(saved) == before, 'recovery backup mismatch')
            originals[path] = saved
            changed.append((path, mode))
    for path, mode in reversed(changed):
        pending = path.parent / ('.social-rollback-' + str(uuid.uuid4()))
        create(pending, originals[path], mode)
        os.replace(pending, path)
        sync_dir(path.parent)
    for path, mode, before, _ in files:
        need(digest(read_protected(path, mode, owner)) == before, 'recovery rollback uncertain')
    observe()
    committed = backup / 'COMMITTED'
    if os.path.lexists(committed):
        need(read_protected(committed, 0o600, owner) == b'cascade-v1\n',
             'recovery committed marker mismatch')
        committed.unlink()
        sync_dir(backup)
    rolled = backup / 'ROLLED_BACK'
    if not os.path.lexists(rolled):
        create(rolled, b'cascade-v1\n', 0o600)
    else:
        need(read_protected(rolled, 0o600, owner) == b'cascade-v1\n',
             'recovery rollback marker mismatch')
    sync_dir(backup)
    (backup / 'IN_PROGRESS').unlink()
    sync_dir(backup)


def unique(pairs):
    result = dict(pairs)
    need(len(result) == len(pairs), 'duplicate bundle field')
    return result


def main():
    need(os.geteuid() == 0 and Path('/etc/machine-id').read_text().strip() == MACHINE,
         'wrong host or user')
    recovery = len(sys.argv) == 4 and sys.argv[1] == '--recover'
    need(len(sys.argv) == 2 or recovery, 'bundle argument required')
    bundle = Path(sys.argv[2] if recovery else sys.argv[1])
    backup = Path(sys.argv[3]) if recovery else None
    if recovery:
        import re
        need(backup.parent == STATE and re.fullmatch(
            r'provider-recovery-install-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}',
            backup.name), 'invalid recovery directory')
        info = backup.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
             and stat.S_IMODE(info.st_mode) == 0o700, 'recovery directory custody')
    raw = read_protected(bundle, 0o600, maximum=1000000)
    value = json.loads(raw, object_pairs_hook=unique)
    need(type(value) is dict and set(value) == {'version', 'files'} and type(value['version']) is int and value['version'] == 1
         and type(value['files']) is list and len(value['files']) == len(ALLOWED), 'bundle shape')
    files = []
    seen = set()
    for item in value['files']:
        need(type(item) is dict and set(item) == {'path', 'content'} and item['path'] in ALLOWED
             and item['path'] not in seen and type(item['content']) is str, 'bundle item')
        seen.add(item['path'])
        mode, before, after = ALLOWED[item['path']]
        content = item['content'].encode()
        need(digest(content) == after, 'bundle postimage mismatch')
        files.append((Path(item['path']), mode, before, content))
    need(seen == set(ALLOWED), 'bundle incomplete')
    state_info = STATE.lstat()
    need(stat.S_ISDIR(state_info.st_mode) and state_info.st_uid == 0
         and stat.S_IMODE(state_info.st_mode) == 0o700, 'state directory custody')
    lock = STATE / '.posts-once.lock'
    fd = os.open(lock, os.O_RDWR | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        need(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and st.st_nlink == 1
             and stat.S_IMODE(st.st_mode) == 0o600
             and (st.st_dev, st.st_ino) == (lock.lstat().st_dev, lock.lstat().st_ino),
             'native lock custody')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for entry in os.scandir(STATE):
            if not entry.name.startswith('provider-recovery-install-'):
                continue
            need(entry.is_dir(follow_symlinks=False), 'invalid prior installation directory')
            if recovery and Path(entry.path) == backup:
                continue
            need(not os.path.lexists(Path(entry.path) / 'IN_PROGRESS'), 'unfinished prior installation')
        if fd != 9:
            os.dup2(fd, 9)
            os.close(fd)
            fd = 9
        os.set_inheritable(fd, True)
        def observe():
            need((os.fstat(fd).st_dev, os.fstat(fd).st_ino) ==
                 (lock.lstat().st_dev, lock.lstat().st_ino), 'native lock changed')
            result = subprocess.run([FENCE, 'admit'], capture_output=True, timeout=300,
                                    pass_fds=(fd,), check=True, text=True)
            need(result.stdout.strip() == 'social_monitor_collection_v2', 'native admission refused')
        def interrupted(signum, _frame):
            raise RuntimeError(f'interrupted by signal {signum}')
        for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(signum, interrupted)
        if recovery:
            rollback_interrupted(backup, files, observe)
            print(json.dumps({'status': 'rolled_back', 'backup': str(backup)}))
        else:
            backup = STATE / ('provider-recovery-install-' + str(uuid.uuid4()))
            install(files, backup, observe)
            print(json.dumps({'status': 'installed', 'backup': str(backup)}))
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print('cascade installation refused: ' + type(error).__name__, file=sys.stderr)
        sys.exit(78)
