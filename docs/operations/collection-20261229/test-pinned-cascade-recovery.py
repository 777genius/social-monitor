#!/usr/bin/env python3
"""Combine private pinned host preimages with the *synthetic* journal model.

This creates only disposable local files and runs no native host guards. It
requires the privately captured preimages, which are neither copied into the
repository nor printed. It does not qualify an installer or authorize release.
"""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def prepare(root, before, after):
    for folder, generation in (('live', before), ('candidate', after)):
        directory = root / folder
        directory.mkdir(mode=0o700)
        for name, data in generation.items():
            target = directory / name
            target.write_bytes(data)
            target.chmod(0o600)
    (root / 'lock').touch(mode=0o600)


def run(operation, root, cut):
    result = subprocess.run([sys.executable, '-B', str(HERE / 'synthetic-cascade-journal.py'),
                             operation, str(root), str(cut)], capture_output=True, timeout=30)
    if result.returncode not in (0, 90):
        raise AssertionError(f'{operation} refused during synthetic test')
    return result.returncode


def contents(root, names):
    return {name: (root / 'live' / name).read_bytes() for name in names}


def main():
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('usage: test-pinned-cascade-recovery.py PRIVATE_PREIMAGE_DIR')
    builder = load('pinned_builder', HERE / 'build-pin-cascade.py')
    graph = load('pinned_graph', HERE / 'test-interrupted-pin-graph.py')
    source = Path(sys.argv[1])
    before = {name: builder.read_private(source / (name + '.before'), value[2])
              for name, value in builder.PREIMAGES.items()}
    policy = builder.read_private(source / 'policy.after', builder.POLICY_POSTIMAGE)
    after = builder.render(before, policy, graph.NEW_IMAGE)
    generations = (before, after)
    graph.verify_stage_sources(generations)
    for phase, cuts in (('install', range(1, 14)), ('recover', range(1, 13))):
        for cut in cuts:
            with tempfile.TemporaryDirectory(prefix='TEST-cascade-journal-', dir='/tmp') as temp:
                root = Path(temp)
                prepare(root, before, after)
                if phase == 'recover' and run('install', root, 6) != 90:
                    raise AssertionError('synthetic install did not stop')
                if run(phase, root, cut) != 90:
                    raise AssertionError('synthetic interruption did not occur')
                current = contents(root, before)
                uniform = current == before or current == after
                if graph.graph_accepts(current, generations) != uniform:
                    raise AssertionError('modeled pin graph accepted a mixed generation')
                if run('recover', root, 0) != 0 or contents(root, before) != before:
                    raise AssertionError('synthetic recovery did not restore preimages')
                if (root / 'active').exists():
                    raise AssertionError('synthetic recovery left an active marker')
    print('SYNTHETIC_PINNED_CASCADE_RECOVERY_PASSED install_cuts=13 recovery_cuts=12')


if __name__ == '__main__':
    main()
