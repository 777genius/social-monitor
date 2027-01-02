#!/usr/bin/env python3
"""Export exact pre-reviewed candidate bytes into a new private bundle."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    if len(sys.argv) != 3:
        raise SystemExit(f'usage: {sys.argv[0]} CAPTURE_DIR NEW_BUNDLE')
    verified = load('social_cascade_verify', 'verify-reconciliation-cascade.py')
    installer = load('social_cascade_install', 'install-cascade.py')
    capture, output = Path(sys.argv[1]), Path(sys.argv[2])
    if capture.is_symlink() or not capture.is_dir():
        raise SystemExit('invalid capture directory')
    files = []
    for name, (relative, before, after) in verified.FILES.items():
        path = '/' + relative
        if path not in installer.ALLOWED or installer.ALLOWED[path][1:] != (before, after):
            raise SystemExit(f'{name}: installer manifest mismatch')
        source = capture / (name + '-combined-after')
        if source.is_symlink() or not source.is_file():
            raise SystemExit(f'{name}: candidate missing')
        content = source.read_bytes()
        if hashlib.sha256(content).hexdigest() != after:
            raise SystemExit(f'{name}: candidate changed')
        files.append({'path': path, 'content': content.decode('utf-8')})
    if set(installer.ALLOWED) != {item['path'] for item in files}:
        raise SystemExit('incomplete installer manifest')
    raw = (json.dumps({'version': 1, 'files': files}, sort_keys=True) + '\n').encode()
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(fd)
    finally:
        os.close(fd)
    print(f'bundle_sha256={hashlib.sha256(raw).hexdigest()} files={len(files)}')


if __name__ == '__main__':
    main()
