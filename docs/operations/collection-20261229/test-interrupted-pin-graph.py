#!/usr/bin/env python3
"""Offline graph check for all old/new combinations; not an installer."""
import importlib.util
import itertools
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('offline_pin_builder', HERE / 'build-pin-cascade.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
NEW_IMAGE = 'e' * 64


def graph_accepts(current, versions):
    """Model the pinned edges; this is not execution of the real host guards."""
    stage = current['stage']
    physical = current['physical']
    router = current['router']
    if stage not in (versions[0]['stage'], versions[1]['stage']): return False
    checks = ((stage, 'physical'), (stage, 'admission'),
              (physical, 'router'), (physical, 'policy'), (physical, 'bootstrap'), (physical, 'admission'),
              (router, 'policy'), (router, 'bootstrap'))
    if any(builder.digest(current[target]).encode() not in source for source, target in checks): return False
    images = [image for image in (builder.OLD_IMAGE, NEW_IMAGE) if image.encode() in router]
    return len(images) == 1 and all(images[0].encode() in current[name] for name in ('bootstrap', 'admission'))


def main():
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('usage: python3 test-interrupted-pin-graph.py EXACT_PREIMAGE_DIR')
    source = Path(sys.argv[1])
    before = {key: builder.read_private(source / (key + '.before'), item[2])
              for key, item in builder.PREIMAGES.items()}
    policy = builder.read_private(source / 'policy.after', builder.POLICY_POSTIMAGE)
    after = builder.render(before, policy, NEW_IMAGE)
    versions = (before, after)
    names = tuple(builder.PREIMAGES)
    for choices in itertools.product((0, 1), repeat=len(names)):
        current = {name: versions[choice][name] for name, choice in zip(names, choices)}
        if graph_accepts(current, versions) != (len(set(choices)) == 1):
            raise AssertionError(f'unexpected pin graph state: {choices}')
    for name in names:
        modified = dict(after); modified[name] += b'\n'
        if graph_accepts(modified, versions): raise AssertionError(f'tampered {name} accepted')
    print('SYNTHETIC_INTERRUPTED_PIN_GRAPH_PASSED')


if __name__ == '__main__':
    main()
