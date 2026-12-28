#!/usr/bin/env python3
"""Build a fixed-source installer and bundle without touching production."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
INSTALLER = HERE.parent / 'collection-20261218/install-cascade.py'
INSTALLER_SHA = 'bf380790b8afa1f2ad25c54f82637e7fee5e091ecf307d25b0fef505a93f8150'
MODES = {'ledger': 0o644, 'hook': 0o644, 'router': 0o755,
         'extra': 0o755, 'physical': 0o644, 'stage': 0o755}


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def create(path, raw):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb', closefd=False) as output:
            output.write(raw)
            output.flush()
            os.fsync(fd)
    finally:
        os.close(fd)


def main():
    if len(sys.argv) != 3:
        raise SystemExit(f'usage: {sys.argv[0]} CAPTURE_DIR NEW_OUTPUT_DIR')
    capture, output = map(Path, sys.argv[1:])
    if capture.is_symlink() or not capture.is_dir():
        raise SystemExit('capture directory invalid')
    spec = importlib.util.spec_from_file_location('fairness_verify', HERE / 'verify-service-fairness-cascade.py')
    verify = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(verify)
    installer = INSTALLER.read_bytes()
    if sha(installer) != INSTALLER_SHA or set(verify.FILES) != set(MODES):
        raise SystemExit('installer or target inventory mismatch')
    original = installer.decode('utf-8')
    start, end = original.index('ALLOWED = {'), original.index('\n\n\ndef need(')
    manifest = 'ALLOWED = {\n' + ''.join(
        f'    {"/" + path!r}: ({MODES[name]:#o}, {before!r}, {after!r}),\n'
        for name, (path, before, after) in verify.FILES.items()) + '}'
    derived = (original[:start] + manifest + original[end:]).replace(
        'A fixed, independently verified nine-file bundle',
        'A fixed, independently verified six-file bundle', 1).encode()
    compile(derived, 'service-fairness-installer', 'exec')
    with tempfile.TemporaryDirectory(prefix='TEST-fairness-bundle-') as directory:
        root = Path(directory)
        for name, (relative, expected, _) in verify.FILES.items():
            source = capture / (name + '-before')
            if source.is_symlink() or not source.is_file() or sha(source.read_bytes()) != expected:
                raise SystemExit(f'{name}: captured preimage mismatch')
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        verify.verify(root, 0)
        subprocess.run(['patch', '--batch', '--fuzz=0', '-p1', '-i', str(verify.PATCH)],
                       cwd=root, check=True, stdout=subprocess.DEVNULL)
        verify.verify(root, 1)
        files = [{'path': '/' + path, 'content': (root / path).read_text()}
                 for path, _, _ in verify.FILES.values()]
    raw = (json.dumps({'version': 1, 'files': files}, sort_keys=True) + '\n').encode()
    output.mkdir(mode=0o700)
    create(output / 'installer.py', derived)
    create(output / 'bundle.json', raw)
    descriptor = os.open(output, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:os.fsync(descriptor)
    finally:os.close(descriptor)
    print(f'installer_sha256={sha(derived)} bundle_sha256={sha(raw)} files={len(files)}')


if __name__ == '__main__':
    main()
