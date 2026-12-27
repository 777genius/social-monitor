#!/usr/bin/env python3
"""Verify exact host-source patch forward and backward in synthetic paths."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

FILES = {
    'ledger': ('usr/local/lib/social-monitor/collector-coordination/ledger.py',
        '768dd33814dba60de6872f64ccd55f354ec94e9032f6a3340dce7b4b24fc0335',
        '7a2864f0a33bcd37cbe796442e997c690f5089923ca6a44bef01310a2bc40c92'),
    'hook': ('usr/local/lib/social-monitor/collector-coordination/coordinator-hook.sh',
        'ac21fb24cd8b264ce40b02d7948f423ccb4d38c615d582994169367c75ec249f',
        '81f0391b047387b308f4b855bf0df83aa36cbbeff507e838791ece775bdb16af'),
    'router': ('usr/local/sbin/social-monitor-posts-once',
        'e126a0f3066bae9b7ee95d803e3b2d39b32ee9c973f47594d96aff2451c9af61',
        'f7c2dcfe4850f7056ed05c33c760565021fcdb7955b598e3ea03002560f7a00c'),
    'extra': ('var/lib/platform/social-monitor/tg-extra/run-channels.sh',
        'ce7ba90510f81e72afcb22512145c2c0cf05a481fc3af57b5a4b761e4f880f4b',
        '92a94c701c07ef7df7736b653df0ef2a80d6ea0a0ea191746b3524d7dd399cc4'),
    'physical': ('usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py',
        '2c32f8025c2f9c9100abe6e92902c7ef048c3c8247e762ea7e85cca5e8ba18c0',
        '8aab152f1ae0a46bb6f85d0d79d9473b77756aec2c793851998137f9294f14f1'),
    'stage': ('usr/local/sbin/social-monitor-posts-current-authority-stage',
        '44e89f6ea60fe099d73a0d1ceb33d484e3348fa3a5dae88ab3c21f1fae2c0381',
        '0475271df567d80f91572f9a7453071dc8b9ebde6faf4bbf7133ac3d09e0dd93'),
}
PATCH = Path(__file__).with_name('provider-service-fairness.patch').resolve()


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify(root, index):
    for name, (relative, before, after) in FILES.items():
        path = root / relative
        if path.is_symlink() or not path.is_file() or sha(path) != (before, after)[index]:
            raise ValueError(f'{name}: exact source mismatch')


def main():
    if len(sys.argv) != 2:
        raise SystemExit(f'usage: {sys.argv[0]} CAPTURE_DIR')
    capture = Path(sys.argv[1])
    if capture.is_symlink() or not capture.is_dir():
        raise SystemExit('capture directory invalid')
    with tempfile.TemporaryDirectory(prefix='TEST-fairness-cascade-') as directory:
        root = Path(directory)
        for name, (relative, before, _) in FILES.items():
            source = capture / (name + '-before')
            if source.is_symlink() or not source.is_file() or sha(source) != before:
                raise ValueError(f'{name}: capture mismatch')
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        verify(root, 0)
        for reverse, index in ((False, 1), (True, 0)):
            command = ['patch', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)]
            if reverse:command.insert(1, '--reverse')
            subprocess.run(command, cwd=root, check=True, stdout=subprocess.DEVNULL)
            verify(root, index)
            if not reverse:
                for name in ('hook', 'router', 'extra'):
                    subprocess.run(['bash', '-n', str(root / FILES[name][0])], check=True)
                for name in ('ledger', 'physical', 'stage'):
                    compile((root / FILES[name][0]).read_bytes(), name, 'exec')
    print('SERVICE_FAIRNESS_EXACT_FORWARD_REVERSE_OK')


if __name__ == '__main__':
    main()
