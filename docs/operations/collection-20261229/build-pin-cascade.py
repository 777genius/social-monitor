#!/usr/bin/env python3
"""Build an offline pin-cascade candidate; this is not release authorization.

The caller must independently qualify the exact image, source revision and CI
run. This tool only transforms six explicitly pinned local source preimages.
It never contacts or changes a host, and never opens an admission.
"""
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

OLD_IMAGE = '1ff8c31914dcedb0d01b24355fecf5f73b9755fb9970994151470084c29d2a34'
PREIMAGES = {
    'router': ('/usr/local/sbin/social-monitor-posts-once', 0o755, '52877564ae27b32a253f842e6afc7d70c13e70740f06f09ee69550bb7eb73b1b'),
    'policy': ('/usr/local/sbin/social-monitor-posts-provider-policy.sh', 0o755, '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43'),
    'admission': ('/usr/local/lib/social-monitor/current-source-guard/current_profile_admission.py', 0o644, 'e1d54a3fef9e1c0841a70488102bd55a0ff34ee63468b848d42b5c52385805ee'),
    'bootstrap': ('/usr/local/lib/social-monitor/current-source-guard/current-slot-collection-bootstrap.sh', 0o644, '79b196d65988639c8ff4673a0723bd1a47dd13e0af46129add81dcc78526c563'),
    'physical': ('/usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py', 0o644, 'a4f2e94c7d1a6d6ba23de341b0dab8af0330ee318652ecb5daad1726508cde79'),
    'stage': ('/usr/local/sbin/social-monitor-posts-current-authority-stage', 0o755, '80b0c3406aff17c160cba1a0ebf5ae37daa07ed3397775ccbc6110208818804e'),
}
POLICY_POSTIMAGE = '46ae23cec7fc2654601ea701cd6a828dbe61cf0a8aa0d05d90746f2d9487e8ab'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_private(path, expected):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or
                before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o600 or
                before.st_size <= 0 or before.st_size > 2_000_000):
            raise ValueError('unsafe local preimage')
        data = bytearray()
        while len(data) < before.st_size:
            block = os.read(fd, min(65536, before.st_size - len(data)))
            if not block:
                raise ValueError('short local preimage')
            data.extend(block)
        after = os.fstat(fd)
        identity = lambda item: (item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns, item.st_ctime_ns)
        named = os.stat(path, follow_symlinks=False)
        if identity(before) != identity(after) or identity(before) != identity(named) or digest(data) != expected:
            raise ValueError('local preimage changed')
        return bytes(data)
    finally:
        os.close(fd)


def replace_once(data, old, new):
    old, new = old.encode('ascii'), new.encode('ascii')
    if data.count(old) != 1:
        raise ValueError('source pin count changed')
    return data.replace(old, new, 1)


def render(before, policy, image):
    if not re.fullmatch(r'[0-9a-f]{64}', image) or image == OLD_IMAGE or digest(policy) != POLICY_POSTIMAGE:
        raise ValueError('candidate image or policy invalid')
    if set(before) != set(PREIMAGES) or any(digest(before[k]) != v[2] for k, v in PREIMAGES.items()):
        raise ValueError('source preimages invalid')
    after = {'policy': policy}
    after['bootstrap'] = replace_once(before['bootstrap'], OLD_IMAGE, image)
    after['admission'] = replace_once(before['admission'], OLD_IMAGE, image)
    after['router'] = replace_once(before['router'], OLD_IMAGE, image)
    for key in ('bootstrap', 'policy'):
        after['router'] = replace_once(after['router'], digest(before[key]), digest(after[key]))
    after['physical'] = before['physical']
    for key in ('router', 'bootstrap', 'admission', 'policy'):
        after['physical'] = replace_once(after['physical'], digest(before[key]), digest(after[key]))
    after['stage'] = before['stage']
    for key in ('physical', 'admission'):
        after['stage'] = replace_once(after['stage'], digest(before[key]), digest(after[key]))
    return after


def write_new(path, raw):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
    finally:
        os.close(fd)


def main():
    if not __debug__ or len(sys.argv) != 6:
        raise SystemExit('usage: build-pin-cascade.py PREIMAGE_DIR NEW_DIR IMAGE_SHA256 SOURCE_SHA CI_RUN_ID')
    source, output, image, revision, run_id = Path(sys.argv[1]), Path(sys.argv[2]), *sys.argv[3:]
    if not re.fullmatch(r'[0-9a-f]{40}', revision) or not re.fullmatch(r'[1-9][0-9]{0,19}', run_id):
        raise SystemExit('invalid candidate metadata')
    before = {key: read_private(source / (key + '.before'), item[2]) for key, item in PREIMAGES.items()}
    policy = read_private(source / 'policy.after', POLICY_POSTIMAGE)
    after = render(before, policy, image)
    output.mkdir(mode=0o700)
    for key, data in after.items():
        target = output / (key + '.after')
        write_new(target, data)
        if key in ('router', 'policy', 'bootstrap'):
            subprocess.run(['bash', '-n', str(target)], check=True)
        else:
            ast.parse(data, filename=key)
    manifest = {'qualification': 'UNQUALIFIED_OFFLINE_CANDIDATE', 'image_sha256': image,
                'source_sha': revision, 'ci_run_id': run_id,
                'files': [{'name': key, 'path': PREIMAGES[key][0], 'mode': oct(PREIMAGES[key][1]),
                           'before': PREIMAGES[key][2], 'after': digest(after[key])}
                          for key in PREIMAGES]}
    write_new(output / 'manifest.json', (json.dumps(manifest, sort_keys=True) + '\n').encode())
    print('UNQUALIFIED_OFFLINE_CANDIDATE')


if __name__ == '__main__':
    main()
