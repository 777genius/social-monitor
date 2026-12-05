#!/usr/bin/env python3
"""Capture only private metadata for existing-source-copy maintenance."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from admission import Refusal, require, transform, validate_admin_basic
from bootstrap import retarget
import frontend
from install import (MACHINE_ID, active_basic_metadata, check_runtime, check_target, digest,
                     exclusive, open_pinned, private_ancestry, run)

PATHS = {'config': '/etc/platform/projects/social-monitor/secrets/nginx-default-source.conf',
         'basic': '/etc/platform/projects/social-monitor/secrets/nginx-admin-source.htpasswd',
         'entrypoint': '/srv/platform/projects/social-monitor/deploy/private-api/frontend-entrypoint.sh',
         'lock': '/var/lib/social-monitor-release/controller.lock'}


def pin(path):
    path = Path(path)
    private_ancestry(path.parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                and not info.st_mode & 0o022, 'preflight-file-custody')
        data = os.read(fd, 1048577)
        require(len(data) <= 1048576, 'preflight-file-size')
        after = os.fstat(fd)
        require((info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
                and (path.stat().st_dev, path.stat().st_ino) == (info.st_dev, info.st_ino), 'preflight-file-changed')
        return {'path': str(path), 'identity': [info.st_dev, info.st_ino], 'mode': stat.S_IMODE(info.st_mode),
                'sha256': digest(data)}, data
    finally:
        os.close(fd)


def capture(username):
    require(os.geteuid() == 0 and Path('/etc/machine-id').read_text().strip() == MACHINE_ID, 'machine-identity')
    require(re.fullmatch(r'[a-z][a-z0-9_-]{7,63}', username), 'basic-username-shape')
    lock_spec, _ = pin(PATHS['lock'])
    lock, _ = open_pinned(lock_spec)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        manifest = {'machineId': MACHINE_ID, 'container': 'platform-social-monitor-frontend-1',
                    'username': username, 'lock': lock_spec}
        contents = {}
        for name in ('config', 'basic', 'entrypoint'):
            manifest[name], contents[name] = pin(PATHS[name])
        require(not any(line.startswith(username.encode() + b':') for line in contents['basic'].splitlines()), 'basic-user-exists')
        validate_admin_basic(contents['config'])
        transform(contents['config'])
        require(retarget(contents['entrypoint'], digest(contents['basic']), digest(contents['basic']),
                         digest(contents['config']), digest(contents['config'])) == contents['entrypoint'], 'bootstrap-current-guards')
        core, _ = pin(frontend.CORE)
        manifest['componentsSha256'] = core['sha256']
        manifest['frontend'] = frontend.observation(frontend.read_frontend(manifest, run))
        actual = active_basic_metadata(manifest)
        require(actual['sha256'] == digest(contents['basic']), 'active-basic-source-diverged')
        manifest['activeBasicStat'] = actual['stat']
        check_target(manifest)
        current = check_runtime(manifest)
        frontend.compose_prefix(manifest, current, run)
        return manifest
    finally:
        os.close(lock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--username', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    try:
        output = Path(args.output)
        private_ancestry(output.parent)
        exclusive(output, (json.dumps(capture(args.username), indent=2) + '\n').encode())
        print('preliminary-private-metadata-captured')
    except Refusal as error:
        print(str(error))
        raise SystemExit(1)
    except BaseException:
        print('preliminary-private-metadata-capture-failed')
        raise SystemExit(1)


if __name__ == '__main__':main()
