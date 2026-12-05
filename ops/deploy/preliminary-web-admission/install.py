#!/usr/bin/env python3
"""Finite nginx maintenance. No private configuration/password output."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from admission import ADMIN, Refusal, append_basic, require, server_span, transform
from bootstrap import BASIC_ACTIVE, BASIC_SOURCE, retarget
import frontend

MACHINE_ID = 'b28fc7b17042414386eb9b114046e50c'
COMMAND_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/nonexistent',
               'LC_ALL': 'C', 'COMPOSE_DISABLE_ENV_FILE': '1'}
FILES = {'config': ('original.conf', 'candidate.conf'),
         'basic': ('original.htpasswd', 'candidate.htpasswd'),
         'entrypoint': ('original.bootstrap', 'candidate.bootstrap')}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def new_basic_line(username, password):
    # The pinned Ubuntu operator runs Python3.12 with system libcrypt bcrypt.
    # Python3.13+ deliberately refuses; do not silently downgrade the hash.
    try:
        import crypt
        hashed = crypt.crypt(password.decode('ascii'), crypt.mksalt(crypt.METHOD_BLOWFISH, rounds=4096))
    except (ImportError, AttributeError, ValueError):
        raise Refusal('bcrypt-runtime-unavailable') from None
    require(isinstance(hashed, str), 'bcrypt-generation-failed')
    return (username + ':' + hashed + '\n').encode('ascii')


class CommandFailure(Refusal):
    """Safe command outcome only: never argv, env, output or private stderr."""
    def __init__(self, stage, family, status=None, signal=None, timed_out=False, error_name=None):
        self.safe = {'stage': stage, 'programFamily': family, 'exitStatus': status,
                     'signal': signal, 'timedOut': timed_out, 'errorName': error_name}
        reason = 'timeout' if timed_out else f'signal-{signal}' if signal else f'exit-{status}' if status is not None else error_name
        super().__init__(f'{stage}:{family}:{reason}')


def command_family(args):
    if args[:2] == ['docker', 'inspect']:
        return 'docker-inspect'
    if args[:2] == ['docker', 'exec']:
        return {'nginx': 'docker-exec-nginx-test', 'sha256sum': 'docker-exec-basic-sha',
                'stat': 'docker-exec-basic-stat'}.get(args[3] if len(args) > 3 else '', 'docker-exec')
    return 'docker-compose' if args[:2] == ['docker', 'compose'] else 'other-maintenance-command'


def run(args, input_data=None, *, timeout=30, stage='maintenance'):
    family = command_family(args)
    try:
        result = subprocess.run(args, input=input_data, capture_output=True, timeout=timeout, env=COMMAND_ENV)
    except subprocess.TimeoutExpired:
        raise CommandFailure(stage, family, timed_out=True) from None
    except OSError as error:
        raise CommandFailure(stage, family, error_name=type(error).__name__) from None
    if result.returncode:
        raise CommandFailure(stage, family, status=result.returncode if result.returncode > 0 else None,
                             signal=-result.returncode if result.returncode < 0 else None)
    return result.stdout


def private_ancestry(path):
    require(path.is_absolute(), "absolute-path-required")
    for parent in (path, *path.parents):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
                and not stat.S_IMODE(info.st_mode) & 0o022, "unsafe-directory")


def open_pinned(spec):
    path = Path(spec["path"])
    private_ancestry(path.parent)
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == spec["mode"]
                and not stat.S_IMODE(info.st_mode) & 0o022, "unsafe-pinned-file")
        require([info.st_dev, info.st_ino] == spec["identity"], "pinned-file-identity")
        require((path.stat().st_dev, path.stat().st_ino) == (info.st_dev, info.st_ino), "pinned-path-replaced")
        data = os.read(fd, 1048577)
        allowed = spec['sha256'] if isinstance(spec['sha256'], list) else [spec['sha256']]
        require(len(data) <= 1048576 and digest(data) in allowed, "pinned-file-digest")
        return fd, data
    except BaseException:
        os.close(fd)
        raise


def write_fd(fd, data):
    os.lseek(fd, 0, os.SEEK_SET)
    os.ftruncate(fd, 0)
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        require(written > 0, "write-incomplete")
        view = view[written:]
    os.fsync(fd)


def verify_fd(fd, expected):
    os.lseek(fd, 0, os.SEEK_SET)
    require(os.read(fd, 1048577) == expected, "file-content-changed")


def exclusive(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        write_fd(fd, data)
    finally:
        os.close(fd)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def mounted_readonly(mounts, host_path, container_path):
    reference = Path(container_path)
    if not reference.is_absolute() or '..' in reference.parts:
        return False
    covering = [m for m in mounts if Path(m['Destination']) == reference
                or Path(m['Destination']) in reference.parents]
    if not covering:
        return False
    depth = max(len(Path(m['Destination']).parts) for m in covering)
    deepest = [m for m in covering if len(Path(m['Destination']).parts) == depth]
    if len(deepest) != 1 or deepest[0]['RW']:
        return False
    selected = deepest[0]
    return Path(selected['Source']) / reference.relative_to(selected['Destination']) == Path(host_path)


def check_target(manifest):
    require(os.geteuid() == 0, "root-required")
    require(Path("/etc/machine-id").read_text().strip() == MACHINE_ID == manifest["machineId"], "machine-identity")
    require(manifest["container"] == "platform-social-monitor-frontend-1", "frontend-container")
    require(manifest["config"]["path"] == "/etc/platform/projects/social-monitor/secrets/nginx-default-source.conf", "config-path")
    require(manifest["lock"]["path"] == "/var/lib/social-monitor-release/controller.lock", "maintenance-lock-path")
    require(manifest['basic']['path'] == '/etc/platform/projects/social-monitor/secrets/nginx-admin-source.htpasswd', 'basic-source-path')
    require(manifest['entrypoint']['path'] == '/srv/platform/projects/social-monitor/deploy/private-api/frontend-entrypoint.sh', 'bootstrap-source-path')


def check_runtime(manifest, same_process=True, run_command=None):
    value = frontend.read_frontend(manifest, run if run_command is None else run_command)
    observed = frontend.observation(value)
    frontend.check_baseline(observed, manifest['frontend'], same_process)
    mounts = value['Mounts']
    require(mounted_readonly(mounts, manifest["config"]["path"], "/etc/nginx/conf.d/default.conf"), "config-mount-changed")
    require(mounted_readonly(mounts, manifest['basic']['path'], BASIC_SOURCE), 'basic-source-mount-changed')
    require(mounted_readonly(mounts, manifest['entrypoint']['path'], '/run/bootstrap/frontend-entrypoint.sh'), 'bootstrap-mount-changed')
    return observed


def active_basic_metadata(manifest, run_command=None):
    command = run if run_command is None else run_command
    prefix = ['docker', 'exec', manifest['container']]
    checksum = command(prefix + ['sha256sum', BASIC_ACTIVE]).decode().split()
    require(len(checksum) == 2 and re.fullmatch(r'[0-9a-f]{64}', checksum[0])
            and checksum[1] == BASIC_ACTIVE, 'active-basic-sha-shape')
    metadata = command(prefix + ['stat', '-c', '%F:%u:%g:%a:%h', BASIC_ACTIVE]).decode().strip()
    require(re.fullmatch(r'regular file:[0-9]+:[0-9]+:[0-7]{3,4}:1', metadata), 'active-basic-file-shape')
    return {'sha256': checksum[0], 'stat': metadata}


def check_active_basic(manifest, expected_digest):
    actual = active_basic_metadata(manifest)
    require(actual['sha256'] == expected_digest, 'active-basic-source-diverged')
    require(actual['stat'] == manifest['activeBasicStat'], 'active-basic-stat-changed')


def recheck_names(manifest, descriptors, contents):
    for name, fd in descriptors.items():
        path = Path(manifest[name]['path'])
        current = path.lstat()
        held = os.fstat(fd)
        require(stat.S_ISREG(current.st_mode) and [current.st_dev, current.st_ino] == manifest[name]['identity']
                and (held.st_dev, held.st_ino) == (current.st_dev, current.st_ino)
                and current.st_uid == 0 and current.st_nlink == 1
                and stat.S_IMODE(current.st_mode) == manifest[name]['mode'], 'managed-name-changed')
        verify_fd(fd, contents[name])


def write_files(descriptors, contents):
    for name, fd in descriptors.items():
        write_fd(fd, contents[name])
        verify_fd(fd, contents[name])


def install(manifest, output):
    check_target(manifest)
    private_ancestry(output.parent)
    os.mkdir(output, 0o700)
    lock, _ = open_pinned(manifest["lock"])
    descriptors = {}
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        before = check_runtime(manifest)
        prefix = frontend.compose_prefix(manifest, before, run)
        original = {}
        for name in FILES:
            fd, data = open_pinned(manifest[name])
            descriptors[name], original[name] = fd, data
        check_active_basic(manifest, digest(original['basic']))
        start, end = server_span(original['config'].decode(), ADMIN)
        files = re.findall(r"\bauth_basic_user_file\s+([^;]+);", original['config'].decode()[start:end])
        require(files == [BASIC_ACTIVE], 'basic-active-reference-changed')
        candidate = {'config': transform(original['config'])}
        password = secrets.token_urlsafe(36).encode()
        username = manifest["username"]
        require(re.fullmatch(r"[a-z][a-z0-9_-]{7,63}", username), "basic-username-shape")
        hashed = new_basic_line(username, password)
        candidate['basic'] = append_basic(original['basic'], username, hashed)
        candidate['entrypoint'] = retarget(original['entrypoint'], digest(original['basic']), digest(candidate['basic']),
                                            digest(original['config']), digest(candidate['config']))
        for name, (old_file, new_file) in FILES.items():
            exclusive(output / old_file, original[name])
            exclusive(output / new_file, candidate[name])
        exclusive(output / 'new-basic-password', password + b'\n')
        nginx = ["docker", "exec", manifest["container"], "nginx"]
        run(nginx + ["-t"])
        recheck_names(manifest, descriptors, original)
        exclusive(output / 'prepare-intent.json', b'{"status":"write-candidate-sources-before-nginx-validation"}\n')
        try:
            write_files(descriptors, candidate)
            run(nginx + ["-t"])
            check_runtime(manifest)
            frontend.compose_prefix(manifest, before, run)
            recheck_names(manifest, descriptors, candidate)
            check_active_basic(manifest, digest(original['basic']))
        except BaseException:
            write_files(descriptors, original)
            run(nginx + ["-t"])
            exclusive(output / 'receipt.json', b'{"status":"validation-failed-original-sources-restored-no-recreate"}\n')
            raise
        # Never catch an availability-effect failure with a blind rollback/retry.
        frontend.force_once(manifest, output, prefix, before)
        from readiness import observe_recreated
        try:
            after, observation = observe_recreated(manifest, before, digest(candidate['basic']))
        except Refusal as error:
            exclusive(output / 'post-recreate-observation.json', (json.dumps(error.observation) + '\n').encode())
            raise
        exclusive(output / 'post-recreate-observation.json', (json.dumps(observation) + '\n').encode())
        receipt = {'status': 'recreated-awaiting-normal-origin-verification', 'username': username,
                   'before': before, 'after': after,
                   'sourcesBeforeSha256': {k: digest(v) for k, v in original.items()},
                   'sourcesAfterSha256': {k: digest(v) for k, v in candidate.items()}}
        exclusive(output / "receipt.json", (json.dumps(receipt, indent=2) + "\n").encode())
    finally:
        for fd in [*descriptors.values(), lock]:
            if fd is not None:
                os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        path = Path(args.manifest)
        private_ancestry(path.parent)
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600, "manifest-private")
        install(json.loads(path.read_bytes()), Path(args.output))
        print("preliminary-admission-installed-awaiting-verification")
    except Refusal as error:
        print(str(error))
        raise SystemExit(1)
    except BaseException:
        print("preliminary-admission-failed")
        raise SystemExit(1)


if __name__ == "__main__":
    main()
