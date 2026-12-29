#!/usr/bin/env python3
"""Exercise offline pin-cascade creation using privately captured preimages."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

BUILDER = Path(__file__).with_name('build-pin-cascade.py').resolve()
IMAGE = 'e' * 64
REVISION = 'f' * 40
FILES = ('router', 'policy', 'admission', 'bootstrap', 'physical', 'stage')


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(source, output, image=IMAGE):
    return subprocess.run([sys.executable, '-B', str(BUILDER), str(source), str(output), image,
                           REVISION, '123'], capture_output=True, check=False)


def main():
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('usage: python3 test-pin-cascade.py EXACT_PREIMAGE_DIR')
    captured = Path(sys.argv[1])
    with tempfile.TemporaryDirectory(prefix='TEST-pin-cascade-') as directory:
        root = Path(directory)
        source = root / 'source'
        source.mkdir(mode=0o700)
        for name in (*[key + '.before' for key in FILES], 'policy.after'):
            original = captured / name
            if original.is_symlink() or not original.is_file():
                raise SystemExit('missing preimage')
            shutil.copyfile(original, source / name)
            os.chmod(source / name, 0o600)
        output = root / 'output'
        if run(source, output).returncode != 0:
            raise AssertionError('valid local candidate refused')
        manifest = json.loads((output / 'manifest.json').read_text())
        if (manifest['qualification'] != 'UNQUALIFIED_OFFLINE_CANDIDATE' or
                manifest['image_sha256'] != IMAGE or manifest['source_sha'] != REVISION or
                manifest['ci_run_id'] != '123' or len(manifest['files']) != len(FILES)):
            raise AssertionError('candidate metadata changed')
        modes = {entry['name']: entry['mode'] for entry in manifest['files']}
        if modes != {'router': '0o755', 'policy': '0o755', 'admission': '0o600',
                     'bootstrap': '0o644', 'physical': '0o644', 'stage': '0o755'}:
            raise AssertionError('captured host file modes changed')
        for entry in manifest['files']:
            if entry['after'] != sha(output / (entry['name'] + '.after')):
                raise AssertionError('postimage digest mismatch')
        if run(source, output).returncode == 0:
            raise AssertionError('existing output overwritten')
        for index, image in enumerate(('E' * 64, 'a' * 63, '1ff8c31914dcedb0d01b24355fecf5f73b9755fb9970994151470084c29d2a34')):
            if run(source, root / ('invalid-' + str(index)), image).returncode == 0:
                raise AssertionError('invalid image accepted')
        for name in (*[key + '.before' for key in FILES], 'policy.after'):
            path = source / name
            original = path.read_bytes()
            path.write_bytes(original + b'\n')
            if run(source, root / ('tampered-' + name)).returncode == 0:
                raise AssertionError(f'tampered preimage accepted: {name}')
            path.write_bytes(original)
        path = source / 'router.before'
        path.unlink()
        path.symlink_to(captured / 'router.before')
        if run(source, root / 'symlink').returncode == 0:
            raise AssertionError('symlink preimage accepted')
        subprocess.run([sys.executable, '-B', str(BUILDER.with_name('test-attempt-image-transition.py')),
                        str(captured)], check=True)
        subprocess.run([sys.executable, '-B', str(BUILDER.with_name('test-interrupted-pin-graph.py')),
                        str(captured)], check=True)
        print('PIN_CASCADE_REGRESSION_PASSED')


if __name__ == '__main__':
    main()
