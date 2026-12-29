#!/usr/bin/env python3
"""Offline graph check for all old/new combinations; not an installer."""
import ast
import hashlib
import importlib.util
import itertools
from pathlib import Path
import stat
import sys
from types import SimpleNamespace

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


def stage_verifier(data):
    """Extract the real pure file verifier; filesystem metadata is synthetic."""
    tree = ast.parse(data.decode('utf8'))
    chosen = [node for node in tree.body if
              (isinstance(node, ast.ClassDef) and node.name == 'Refused') or
              (isinstance(node, ast.FunctionDef) and node.name in ('need', 'safe_source'))]
    assignments = [node.value for node in tree.body if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == 'SOURCES' for target in node.targets)]
    if len(chosen) != 3 or len(assignments) != 1: raise AssertionError('stage verifier shape changed')
    pins = ast.literal_eval(assignments[0])
    scope = {'stat': stat, 'hashlib': hashlib, 'MAX_SOURCE': 16_777_216}
    exec(compile(ast.fix_missing_locations(ast.Module(body=chosen, type_ignores=[])), '<synthetic-stage>', 'exec'), scope)
    return scope['safe_source'], pins


def verify_stage_sources(versions):
    for stage_choice, content_choice in itertools.product((0, 1), repeat=2):
        verify, pins = stage_verifier(versions[stage_choice]['stage'])
        for source_name, pin_name in (('physical', 'physical_operator_epoch'), ('admission', 'current_profile_admission')):
            raw = versions[content_choice][source_name]
            info = SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0, st_gid=0, st_nlink=1, st_size=len(raw))
            try: verify(info, raw, pins[pin_name]); accepted = True
            except ValueError: accepted = False
            if accepted != (stage_choice == content_choice):
                raise AssertionError('actual stage verifier accepted wrong source generation')
            if stage_choice == content_choice:
                for attr, value in (('st_uid', 1), ('st_gid', 1), ('st_nlink', 2), ('st_mode', stat.S_IFREG | 0o666)):
                    unsafe = SimpleNamespace(**vars(info)); setattr(unsafe, attr, value)
                    try: verify(unsafe, raw, pins[pin_name])
                    except ValueError: continue
                    raise AssertionError('actual stage verifier accepted unsafe source metadata')


def main():
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('usage: python3 test-interrupted-pin-graph.py EXACT_PREIMAGE_DIR')
    source = Path(sys.argv[1])
    before = {key: builder.read_private(source / (key + '.before'), item[2])
              for key, item in builder.PREIMAGES.items()}
    policy = builder.read_private(source / 'policy.after', builder.POLICY_POSTIMAGE)
    after = builder.render(before, policy, NEW_IMAGE)
    versions = (before, after)
    verify_stage_sources(versions)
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
