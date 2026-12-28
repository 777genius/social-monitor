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
        'f429312241d00be2cefe431cb1f69ec9f978e6dc03351e89f48da1ec11f7847b'),
    'hook': ('usr/local/lib/social-monitor/collector-coordination/coordinator-hook.sh',
        'ac21fb24cd8b264ce40b02d7948f423ccb4d38c615d582994169367c75ec249f',
        '93dd07a21c5c70387d329bb69de6b7066869eaaec8a04c192cb1fad57b81a1a7'),
    'router': ('usr/local/sbin/social-monitor-posts-once',
        'e126a0f3066bae9b7ee95d803e3b2d39b32ee9c973f47594d96aff2451c9af61',
        '52877564ae27b32a253f842e6afc7d70c13e70740f06f09ee69550bb7eb73b1b'),
    'extra': ('var/lib/platform/social-monitor/tg-extra/run-channels.sh',
        'ce7ba90510f81e72afcb22512145c2c0cf05a481fc3af57b5a4b761e4f880f4b',
        'd328dc9b338c09fdcdc3f9af95bbcf25e0deff43f8afe45f46e40ac2bf864521'),
    'physical': ('usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py',
        '2c32f8025c2f9c9100abe6e92902c7ef048c3c8247e762ea7e85cca5e8ba18c0',
        'a4f2e94c7d1a6d6ba23de341b0dab8af0330ee318652ecb5daad1726508cde79'),
    'stage': ('usr/local/sbin/social-monitor-posts-current-authority-stage',
        '44e89f6ea60fe099d73a0d1ceb33d484e3348fa3a5dae88ab3c21f1fae2c0381',
        '80b0c3406aff17c160cba1a0ebf5ae37daa07ed3397775ccbc6110208818804e'),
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
