#!/usr/bin/env python3
"""Verify an exact captured production-source cascade without host writes."""
import hashlib
import pathlib
import shutil
import subprocess
import sys
import tempfile

FILES = {
    'policy': ('usr/local/sbin/social-monitor-posts-provider-policy.sh',
        '1d86ed8fbe0e296fdc5fd5c3cf00df57c2864ffd845c6df0695424baf1340359',
        '0bdcf96acec5c7b3e4eb13cdcc16114e983a8abb03f1897b86fb649a4f24bf43'),
    'coordinator': ('usr/local/lib/social-monitor/collector-coordination/coordinator.py',
        '84d1b0ccb57a85e118e9ecb9de6aff987e794042c2916a54da5a2eacd3d2a172',
        '85bf0a1448325b11ae42eef92d281f225852a686146e5c3b301109e38fac1e15'),
    'records': ('usr/local/lib/social-monitor/collector-coordination/records.py',
        '9998b2ef378ce3f6ba3b1b3a78e9e51869fe8587bd6aa8fa2898fb8179bc4645',
        '89af8a480201b62c03fd1c29715b03f0b013317b6f470b50a91e714356a1ebb0'),
    'terminal_evidence': ('usr/local/lib/social-monitor/collector-coordination/terminal_evidence.py',
        '88dd35da59031823caa28cb36ece6d3c478e76133a7d5ac12bc837d4c17c67dc',
        '91f720d4b3ef95cefe2cd8373bc460376a51cb1d77c37b87042d3879f2bd9f2e'),
    'hook': ('usr/local/lib/social-monitor/collector-coordination/coordinator-hook.sh',
        'e8b2770cc7deefb63943e71024585181a5305bbb851b17b821842b508e1e8d5f',
        'ac21fb24cd8b264ce40b02d7948f423ccb4d38c615d582994169367c75ec249f'),
    'extra': ('var/lib/platform/social-monitor/tg-extra/run-channels.sh',
        '528d5c10e7bbf926cf9616c607287ba2328a916927200a5f4c629c7383545936',
        'ce7ba90510f81e72afcb22512145c2c0cf05a481fc3af57b5a4b761e4f880f4b'),
    'router': ('usr/local/sbin/social-monitor-posts-once',
        '1ae675b99b97501800340cbd082ef319b75fd87f1764c69dc0f7815dd57ad000',
        'e126a0f3066bae9b7ee95d803e3b2d39b32ee9c973f47594d96aff2451c9af61'),
    'physical': ('usr/local/lib/social-monitor/current-source-guard/physical_operator_epoch.py',
        '59f53ab035d36508a18f131d2801c263ca6a21a7ec521ca97c1c743b0e2c7b57',
        '2c32f8025c2f9c9100abe6e92902c7ef048c3c8247e762ea7e85cca5e8ba18c0'),
    'stage': ('usr/local/sbin/social-monitor-posts-current-authority-stage',
        '2378f2b9a8a731ba9779787320908fca752298fdb0d3f2886ee87d7ba185dddc',
        '44e89f6ea60fe099d73a0d1ceb33d484e3348fa3a5dae88ab3c21f1fae2c0381'),
}
PATCH = pathlib.Path(__file__).with_name('provider-reconciliation-cascade.patch').resolve()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify(root, column):
    for name, (relative, before, after) in FILES.items():
        path = root / relative
        if path.is_symlink() or not path.is_file() or digest(path) != (before, after)[column]:
            raise ValueError(f'{name}: exact source mismatch')


def main():
    if len(sys.argv) != 2:
        raise SystemExit(f'usage: {sys.argv[0]} CAPTURE_DIR')
    source = pathlib.Path(sys.argv[1])
    if source.is_symlink() or not source.is_dir():
        raise SystemExit('capture directory invalid')
    with tempfile.TemporaryDirectory(prefix='social-cascade-check-') as temporary:
        root = pathlib.Path(temporary)
        for name, (relative, before, _) in FILES.items():
            capture = source / (name + '-combined-before')
            if capture.is_symlink() or not capture.is_file():
                raise SystemExit(f'{name}: capture missing')
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(capture, target)
            if digest(target) != before:
                raise SystemExit(f'{name}: capture changed')
        verify(root, 0)
        for reverse, column in ((False, 1), (True, 0)):
            command = ['patch', '--batch', '--fuzz=0', '-p1', '-i', str(PATCH)]
            if reverse:
                command.insert(1, '--reverse')
            subprocess.run(command, cwd=root, check=True, stdout=subprocess.DEVNULL)
            verify(root, column)
            if not reverse:
                for name in ('policy', 'hook', 'extra', 'router'):
                    subprocess.run(['bash', '-n', str(root / FILES[name][0])], check=True)
                for name in ('coordinator', 'records', 'terminal_evidence', 'physical', 'stage'):
                    compile((root / FILES[name][0]).read_bytes(), name, 'exec')
    print('RECONCILIATION_CASCADE_EXACT_FORWARD_REVERSE_OK')


if __name__ == '__main__':
    main()
