#!/usr/bin/env python3
"""Disposable cascade crash-recovery experiment; refuses non-test roots.

No production paths, guards, images, roles or credentials are touched. A real
installer additionally needs native admission, filesystem custody, reviewed
bundle provenance, authorization and host-specific restart/recovery integration.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

NAMES = ('router', 'policy', 'admission', 'bootstrap', 'physical', 'stage')
MODES = {'router': 0o755, 'policy': 0o755, 'admission': 0o600,
         'bootstrap': 0o644, 'physical': 0o644, 'stage': 0o755}


def need(value, message):
    if not value:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def syncdir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_file(path, expected_mode=0o600):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        need(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1
             and stat.S_IMODE(st.st_mode) == expected_mode and st.st_size <= 100000, 'unsafe fixture file')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            data = stream.read(100001)
        need(len(data) == st.st_size, 'fixture file changed')
        return data
    finally:
        os.close(fd)


def create_file(path, data, mode=0o600):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(data)
            stream.flush()
            os.fsync(fd)
    finally:
        os.close(fd)


def root_path(value):
    root = Path(value)
    need(root.is_absolute() and root.parent.resolve() == Path('/tmp').resolve()
         and re.fullmatch(r'TEST-cascade-journal-[a-z0-9_]+', root.name), 'test root required')
    info = root.lstat()
    need(stat.S_ISDIR(info.st_mode) and not root.is_symlink() and info.st_uid == os.getuid()
         and stat.S_IMODE(info.st_mode) == 0o700, 'unsafe test root')
    return root


def read_manifest(root):
    manifest = json.loads(read_file(root / 'journal' / 'manifest.json'))
    need(type(manifest) is dict and set(manifest) == set(NAMES), 'invalid journal')
    for name in NAMES:
        item = manifest[name]
        need(type(item) is dict and set(item) == {'before', 'after'}
             and all(type(value) is str and re.fullmatch(r'[0-9a-f]{64}', value) for value in item.values()),
             'invalid journal hash')
        need(digest(read_file(root / 'journal' / (name + '.before'))) == item['before'], 'backup changed')
    return manifest


def recover(root, kill_after=0):
    marker = root / 'active'
    if not marker.exists():
        return False
    need(read_file(marker) == b'fixture-journal-v1\n', 'invalid marker')
    manifest = read_manifest(root)
    for name in NAMES:
        current = digest(read_file(root / 'live' / name, MODES[name]))
        need(current in (manifest[name]['before'], manifest[name]['after']), 'unexpected live generation')
    for index, name in enumerate(NAMES, 1):
        target = root / 'live' / name
        if digest(read_file(target, MODES[name])) != manifest[name]['before']:
            staged = root / 'live' / ('.restore-' + name)
            if staged.exists():
                need(digest(read_file(staged, MODES[name])) == manifest[name]['before'], 'unexpected restore file')
            else:
                create_file(staged, read_file(root / 'journal' / (name + '.before')), MODES[name])
            if index + len(NAMES) == kill_after:
                os._exit(90)
            os.replace(staged, target)
            syncdir(target.parent)
        if index == kill_after:
            os._exit(90)
    need(all(digest(read_file(root / 'live' / name, MODES[name])) == manifest[name]['before'] for name in NAMES), 'rollback mismatch')
    for name in NAMES:
        pending = root / 'live' / ('.install-' + name)
        if pending.exists():
            need(digest(read_file(pending, MODES[name])) == manifest[name]['after'], 'unexpected install file')
            pending.unlink()
    syncdir(root / 'live')
    marker.unlink()
    syncdir(root)
    return True


def install(root, kill_after=0):
    need(not (root / 'active').exists(), 'recover previous transaction first')
    journal = root / 'journal'
    need(not journal.exists(), 'new fixture journal required')
    journal.mkdir(mode=0o700)
    manifest = {}
    for name in NAMES:
        before = read_file(root / 'live' / name, MODES[name])
        after = read_file(root / 'candidate' / name, MODES[name])
        need(before != after, 'fixture generation unchanged')
        create_file(journal / (name + '.before'), before)
        manifest[name] = {'before': digest(before), 'after': digest(after)}
    create_file(journal / 'manifest.json', (json.dumps(manifest, sort_keys=True) + '\n').encode())
    syncdir(journal)
    syncdir(root)
    create_file(root / 'active', b'fixture-journal-v1\n')
    syncdir(root)
    if kill_after == 2 * len(NAMES) + 1:
        os._exit(90)
    for index, name in enumerate(NAMES, 1):
        pending = root / 'live' / ('.install-' + name)
        create_file(pending, read_file(root / 'candidate' / name, MODES[name]), MODES[name])
        if index + len(NAMES) == kill_after:
            os._exit(90)
        os.replace(pending, root / 'live' / name)
        syncdir(root / 'live')
        if index == kill_after:
            os._exit(90)
    need(all(digest(read_file(root / 'live' / n, MODES[n])) == manifest[n]['after'] for n in NAMES), 'install mismatch')
    (root / 'active').unlink()
    syncdir(root)


def main():
    need(len(sys.argv) in (3, 4), 'expected operation and fixture root')
    root = root_path(sys.argv[2])
    kill_after = int(sys.argv[3]) if len(sys.argv) == 4 else 0
    need(0 <= kill_after <= 2 * len(NAMES) + 1, 'invalid fixture interruption')
    lock = os.open(root / 'lock', os.O_RDWR | os.O_NOFOLLOW)
    try:
        info = os.fstat(lock)
        need(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
             and stat.S_IMODE(info.st_mode) == 0o600, 'unsafe fixture lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if sys.argv[1] == 'install':
            install(root, kill_after)
        elif sys.argv[1] == 'recover':
            recover(root, kill_after)
        else:
            raise ValueError('unknown fixture operation')
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError) as error:
        print('SYNTHETIC_CASCADE_REFUSED: ' + str(error), file=sys.stderr)
        raise SystemExit(78)
