#!/usr/bin/env python3
"""Verify the recorded patch against supplied exact preimages in a temporary fixture."""
import hashlib
import pathlib
import shutil
import subprocess
import sys
import tempfile

FILES = {
    'usr/local/sbin/social-monitor-posts-provider-policy.sh': (
        '5e24c5dd50081eab89209edcc49fb2de863e317e05dcc1fcd7b802e9952ad2c5',
        'd3a1b10016bef13d510037c3e833ca018755dd1dfa77d937724691ec9021ae01'),
    'usr/local/sbin/social-monitor-posts-once': (
        '1b9e7455ae3eb31d6771d1294b070bad7c45770c6cb5dacc6d88a9c64aa8e858',
        '0fb4d79106b3dac7eac6a76fa237b4fa09cf2067238b8ab4283f0060c8df8f76'),
    'usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py': (
        'c81f1422a180aa9ede4dea36c8dc6981afcc9cbbde3b3109ab5a391a70b0af7d',
        '9c65b669691ec323d3a746a307dc87e874706a7c9100472be18b17390a64229a'),
    'usr/local/sbin/social-monitor-posts-current-authority-stage': (
        '3c0ac9a5c9b175bf2325eb59ea9108231e8582d4f5c67a94587e8aab334b00f0',
        'f1faf2bf92ec16be98733147143ecc59380e4d949d348ce1a2a90e06e95a44cb'),
}
PATCH = pathlib.Path(__file__).with_name('20261129-current-slot-x-rate-limit.patch').resolve()


def verify(root, index):
    for relative, hashes in FILES.items():
        path = root / relative
        if path.is_symlink() or not path.is_file():
            raise ValueError(f'missing or symlink fixture: {relative}')
        if hashlib.sha256(path.read_bytes()).hexdigest() != hashes[index]:
            raise ValueError(f'hash mismatch: {relative}')


def main():
    if len(sys.argv) != 2:
        raise SystemExit(f'usage: {sys.argv[0]} FIXTURE_ROOT')
    source = pathlib.Path(sys.argv[1]).resolve(strict=True)
    verify(source, 0)
    with tempfile.TemporaryDirectory(prefix='social-monitor-policy-test-') as temp:
        fixture = pathlib.Path(temp)
        for relative in FILES:
            target = fixture / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / relative, target)
        for reverse, index in ((False, 1), (True, 0)):
            cmd = ['patch', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)]
            if reverse:
                cmd.insert(1, '--reverse')
            subprocess.run(cmd, cwd=fixture, check=True, stdout=subprocess.DEVNULL)
            verify(fixture, index)
    print('Exact preimages, patch, postimages and reverse verified.')


if __name__ == '__main__':
    main()
