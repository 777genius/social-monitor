#!/usr/bin/env python3
"""Check the captured admission function in an offline, synthetic transition.

This never opens production admission or proves historical receipt custody.
"""
import ast
import datetime as dt
import importlib.util
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('offline_pin_builder', HERE / 'build-pin-cascade.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
NEW_IMAGE = 'e' * 64
LEGACY_IMAGE = '8046ca6fdfabbe3ae2f4b4ef84535626bab64918cbaad4fd1023acf9c7917b52'
X_IMAGE = 'fd12cca1464aabe7fd2e30b7b85aff4ee42790da4896a3b6b891d454f86afb64'
SUFFIX = '11111111-1111-4111-8111-111111111111'
ATTEMPT = '20261229T120000Z-' + SUFFIX
NOW = int(dt.datetime(2026, 12, 29, 12, tzinfo=dt.timezone.utc).timestamp())
UNTIL = '2026-12-29T12:10:00Z'


def load_functions(data):
    parsed = ast.parse(data.decode('utf8'))
    functions = [node for node in parsed.body if isinstance(node, ast.FunctionDef)
                 and node.name in ('deadline_epoch', 'attempt_state')]
    if [node.name for node in functions] != ['deadline_epoch', 'attempt_state']:
        raise AssertionError('admission function inventory changed')
    # The captured module calls attempt_state exactly once, to authorize a new
    # unopened attempt. This is not a proof about other history validators.
    calls = [node for node in ast.walk(parsed) if isinstance(node, ast.Call)
             and isinstance(node.func, ast.Name) and node.func.id == 'attempt_state']
    if len(calls) != 1:
        raise AssertionError('attempt admission call inventory changed')
    namespace = {'dt': dt, 're': re, 'need': lambda condition, message: (
        None if condition else (_ for _ in ()).throw(ValueError(message)))}
    module = ast.fix_missing_locations(ast.Module(body=functions, type_ignores=[]))
    exec(compile(module, '<synthetic-attempt-state>', 'exec'), namespace)
    return namespace['attempt_state']


def state(mode, day, image, *, slot=None, artifact=None):
    if artifact is None:
        if mode == 'current-slot': artifact = f'collection-20261229-{slot}-{SUFFIX}'
        elif mode == 'historical-reddit-x': artifact = f'collection-reddit-x-{day.replace("-", "")}-{SUFFIX}'
        elif mode == 'historical-x-late': artifact = f'collection-x-late-{day.replace("-", "")}-{SUFFIX}'
        else: artifact = f'collection-hn-rss-{day.replace("-", "")}-{SUFFIX}'
    parts = ['STARTED', f'mode={mode}', f'date={day}', f'artifact={artifact}', f'image=sha256:{image}',
             'before=0,0', f'watchdog=social-posts-wd-{SUFFIX}', f'credential_deadline={UNTIL}']
    if slot is not None: parts.append(f'slot={slot}')
    return (' '.join(parts) + '\n').encode()


def accepts(function, raw):
    try:
        return function(raw, ATTEMPT, UNTIL, NOW) == NOW + 600
    except (ValueError, KeyError, UnicodeError):
        return False


def main():
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit('usage: python3 test-attempt-image-transition.py EXACT_PREIMAGE_DIR')
    source = Path(sys.argv[1])
    before = {key: builder.read_private(source / (key + '.before'), item[2])
              for key, item in builder.PREIMAGES.items()}
    policy = builder.read_private(source / 'policy.after', builder.POLICY_POSTIMAGE)
    after = builder.render(before, policy, NEW_IMAGE)
    old, new = load_functions(before['admission']), load_functions(after['admission'])
    old_slot = state('current-slot', '2026-12-29', builder.OLD_IMAGE, slot='12')
    new_slot = state('current-slot', '2026-12-29', NEW_IMAGE, slot='12')
    if not accepts(old, old_slot) or accepts(old, new_slot) or not accepts(new, new_slot) or accepts(new, old_slot):
        raise AssertionError('current-slot image boundary changed')
    for mode, day, image in (('historical-hn-rss', '2026-12-19', LEGACY_IMAGE),
                             ('historical-reddit-x', '2026-12-08', LEGACY_IMAGE),
                             ('historical-x-late', '2026-12-19', X_IMAGE)):
        raw = state(mode, day, image)
        if not accepts(old, raw) or not accepts(new, raw):
            raise AssertionError('historical mode admission changed')
    for raw in (state('current-slot', '2026-12-29', NEW_IMAGE, slot='08'),
                state('current-slot', '2026-12-28', NEW_IMAGE, slot='12'),
                new_slot.replace(b'STARTED ', b'COMPLETED_PARTIAL ', 1),
                state('historical-hn-rss', '2026-12-19', NEW_IMAGE)):
        if accepts(new, raw): raise AssertionError('invalid synthetic attempt accepted')
    print('SYNTHETIC_ATTEMPT_IMAGE_TRANSITION_PASSED')


if __name__ == '__main__':
    main()
