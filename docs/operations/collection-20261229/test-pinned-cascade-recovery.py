#!/usr/bin/env python3
"""Combine private pinned host preimages with the *synthetic* journal model.

This creates only disposable local files and runs no native host guards. It
requires the privately captured preimages, which are neither copied into the
repository nor printed. It does not qualify an installer or authorize release.
"""
import importlib.util
import ast
import hashlib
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


def prepare(root, before, after, modes):
    for folder, generation in (('live', before), ('candidate', after)):
        directory = root / folder
        directory.mkdir(mode=0o700)
        for name, data in generation.items():
            target = directory / name
            target.write_bytes(data)
            target.chmod(modes[name])
    (root / 'lock').touch(mode=0o600)


def run(operation, root, cut):
    result = subprocess.run([sys.executable, '-B', str(HERE / 'synthetic-cascade-journal.py'),
                             operation, str(root), str(cut)], capture_output=True, timeout=30)
    if result.returncode not in (0, 90):
        raise AssertionError(f'{operation} refused during synthetic test')
    return result.returncode


def contents(root, names):
    return {name: (root / 'live' / name).read_bytes() for name in names}


def verify_router_policy(generations):
    """Execute the actual captured shell hash check on private fixture files."""
    with tempfile.TemporaryDirectory(prefix='TEST-cascade-journal-', dir='/tmp') as temp:
        root = Path(temp)
        for router_generation in generations:
            source = router_generation['router'].decode('utf-8')
            begin = source.index('[[ -f $provider_policy && ! -L $provider_policy &&')
            end = source.index(' || exit 78', begin) + len(' || exit 78')
            check = source[begin:end]
            for policy_index, policy_generation in enumerate(generations):
                path = root / ('policy-' + str(policy_index))
                path.write_bytes(policy_generation['policy'])
                path.chmod(0o600)
                result = subprocess.run(['bash', '-c', 'provider_policy=$1\n' + check, '_', str(path)],
                                        capture_output=True, timeout=10)
                if (result.returncode == 0) != (router_generation is policy_generation):
                    raise AssertionError('actual router policy check accepted wrong generation')
            link = root / 'policy-link'
            if not link.exists(): link.symlink_to(root / 'policy-0')
            result = subprocess.run(['bash', '-c', 'provider_policy=$1\n' + check, '_', str(link)],
                                    capture_output=True, timeout=10)
            if result.returncode != 78:
                raise AssertionError('actual router policy check accepted a symlink')


def verify_physical_pin_loop(generations, builder):
    """Run only the captured loop over four pins, with an in-memory reader."""
    paths = {name: Path(builder.PREIMAGES[name][0]) for name in ('router', 'policy', 'bootstrap', 'admission')}
    for physical_index, generation in enumerate(generations):
        tree = ast.parse(generation['physical'].decode('utf-8'))
        assignment = next(node for node in tree.body if isinstance(node, ast.Assign)
                          and any(isinstance(t, ast.Name) and t.id == 'PINS' for t in node.targets))
        scope = {'Path': Path, 'LIB': Path('/usr/local/lib/social-monitor/current-source-guard'),
                 'STATE': Path('/var/lib/platform/social-monitor/collection'),
                 'FENCE': Path('/usr/local/sbin/social-monitor-posts-generation-fence'),
                 'CONTAINED': Path('/usr/local/sbin/social-monitor-posts-failed-contained'),
                 'ROUTER': Path('/usr/local/sbin/social-monitor-posts-once'),
                 'BACKUP': Path('/usr/local/sbin/social-monitor-posts-prewrite-backup')}
        pins = eval(compile(ast.Expression(assignment.value), '<pinned-dict>', 'eval'), {'__builtins__': {}}, scope)
        route = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'FixedRoute')
        method = next(node for node in route.body if isinstance(node, ast.FunctionDef) and node.name == 'pins')
        if not isinstance(method.body[0], ast.For): raise AssertionError('physical verifier shape changed')
        method.body = [method.body[0]]
        scope = {'PINS': {path: pins[path] for path in paths.values()}, 'MAX_JSON': 16_777_216,
                 'digest': lambda raw: hashlib.sha256(raw).hexdigest(),
                 'need': lambda value, reason: None if value else (_ for _ in ()).throw(ValueError(reason))}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[])), '<pinned-loop>', 'exec'), scope)
        for target_index, target in enumerate(generations):
            class Reader:
                def public(self, path, *, source, limit):
                    if source is not True or limit != 16_777_216: raise AssertionError('unexpected reader arguments')
                    return target[next(name for name, expected_path in paths.items() if path == expected_path)]
            subject = type('Fixture', (), {'c': Reader()})()
            try: scope['pins'](subject); accepted = True
            except ValueError: accepted = False
            if accepted != (physical_index == target_index):
                raise AssertionError('actual physical pin loop accepted the wrong generation')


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
    verify_router_policy(generations)
    verify_physical_pin_loop(generations, builder)
    for phase, cuts in (('install', range(1, 14)), ('recover', range(1, 13))):
        for cut in cuts:
            with tempfile.TemporaryDirectory(prefix='TEST-cascade-journal-', dir='/tmp') as temp:
                root = Path(temp)
                prepare(root, before, after, {name: value[1] for name, value in builder.PREIMAGES.items()})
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
                if any((root / 'live' / name).stat().st_mode & 0o777 != value[1]
                       for name, value in builder.PREIMAGES.items()):
                    raise AssertionError('synthetic recovery changed file modes')
                if (root / 'active').exists():
                    raise AssertionError('synthetic recovery left an active marker')
    print('SYNTHETIC_PINNED_CASCADE_RECOVERY_PASSED install_cuts=13 recovery_cuts=12')


if __name__ == '__main__':
    main()
