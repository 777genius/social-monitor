import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal, append_basic, transform
from bootstrap import retarget
from install import FILES, digest
import recover
from test_admission import FIXTURE
from test_install import bootstrap_fixture


class RecoveryTests(unittest.TestCase):
    def exercise(self, mode):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output = root / 'result'; output.mkdir()
            old = {'config': FIXTURE, 'basic': b'existing:opaque-synthetic-hash\n'}
            old['entrypoint'] = bootstrap_fixture(digest(old['basic']))
            new = {'config': transform(FIXTURE), 'basic': append_basic(old['basic'], 'new_test_user', b'new_test_user:$2y$12$' + b'.' * 53 + b'\n')}
            new['entrypoint'] = retarget(old['entrypoint'], digest(old['basic']), digest(new['basic']), digest(old['config']), digest(new['config']))
            for name, (before, after) in FILES.items():
                (output / before).write_bytes(old[name]); (output / after).write_bytes(new[name])
                (root / name).write_bytes(old[name] if name == 'basic' else new[name])
            if mode == 'unknown':(root / 'config').write_bytes(b'partial-write')
            (root / 'lock').write_bytes(b'')
            before = {'id': 'before'}; observed = {'id': 'current'}
            manifest = {'username': 'new_test_user', 'container': 'synthetic-fixture', 'frontend': before,
                        'activeBasicStat': 'synthetic-stat',
                        **{name: {'path': str(root / name), 'sha256': digest(old[name])} for name in FILES},
                        'lock': {'path': str(root / 'lock')}}
            if mode != 'preavailability':
                (output / 'activate-intent.json').write_text('{}')
                (output / 'activate-issuer.json').write_text(json.dumps({'pid': 4242, 'startTicks': 'synthetic-birth'}))
                if mode != 'unterminated':
                    (output / 'activate-issuer-terminal.json').write_text(json.dumps({'issuerTerminal': True,
                        'effectKnownSuccessful': mode != 'unknown-effect', 'timedOut': mode == 'unknown-effect',
                        'interrupted': False, 'exitCode': -9 if mode == 'unknown-effect' else 0}))
            def open_fixture(spec):
                data = Path(spec['path']).read_bytes()
                if isinstance(spec.get('sha256'), list) and digest(data) not in spec['sha256']:
                    raise Refusal('pinned-file-digest')
                return os.open(spec['path'], os.O_RDWR), data
            calls = []
            def force_fixture(*args, **kwargs):
                calls.append('force')
                (output / 'restore-intent.json').write_text('{}')
            runtime_calls = 0
            def runtime(*args, **kwargs):
                nonlocal runtime_calls
                runtime_calls += 1
                if mode == 'unavailable':
                    raise Refusal('frontend-not-running-terminal')
                return {'id': 'restored'} if calls else observed
            with patch.object(recover, 'check_target'), patch.object(recover, 'private_ancestry'), \
                    patch.object(recover, 'private_bytes', side_effect=Path.read_bytes), \
                    patch.object(recover, 'check_runtime', side_effect=runtime), \
                    patch.object(recover, 'active_basic_metadata', return_value={'sha256': digest(b'active-only-user') if mode == 'active-diverged' else digest(old['basic']), 'stat': 'synthetic-stat'}), \
                    patch.object(recover, 'check_active_basic'), \
                    patch('readiness.observe_recreated', return_value=({'id':'restored'}, {'outcome':'ready'})), \
                    patch.object(recover, 'recheck_names'), patch.object(recover, 'open_pinned', side_effect=open_fixture), \
                    patch.object(recover.frontend, 'compose_prefix', return_value=['docker', 'compose']), \
                    patch.object(recover.frontend, 'check_baseline'), patch.object(recover.frontend, 'process_start', return_value=None), \
                    patch.object(recover.frontend, 'force_once', side_effect=force_fixture), patch.object(recover, 'run') as command:
                if mode == 'unknown':
                    with self.assertRaises(Refusal):recover.recover(manifest, output, True, 'current')
                    self.assertEqual((root / 'config').read_bytes(), b'partial-write')
                    self.assertFalse(calls); command.assert_not_called(); return
                state = recover.recover(manifest, output)
                self.assertEqual(state['sources']['basic'], 'original')
                self.assertEqual(state['sources']['entrypoint'], 'candidate')
                command.assert_not_called()
                if mode in ('unavailable', 'active-diverged'):
                    if mode == 'unavailable':self.assertIsNone(state['frontend'])
                    else:self.assertEqual(state['activeBasic'], 'unrecognized-or-unavailable')
                    with self.assertRaisesRegex(Refusal, 'readonly-unrecognized'):
                        recover.recover(manifest, output, True, 'current')
                    self.assertFalse(calls); command.assert_not_called(); return
                if mode == 'unterminated':
                    with self.assertRaises(FileNotFoundError):recover.recover(manifest, output, True, 'current')
                    self.assertFalse(calls); command.assert_not_called(); return
                if mode == 'unknown-effect':
                    with self.assertRaisesRegex(Refusal, 'unknown-docker-effect-readonly-only'):
                        recover.recover(manifest, output, True, 'current')
                    self.assertFalse(calls); command.assert_not_called()
                    self.assertFalse((output / 'restore-prepare-intent.json').exists()); return
                if mode == 'prepare-retry':
                    command.side_effect = [Refusal('synthetic-validation'), None]
                    with self.assertRaisesRegex(Refusal, 'synthetic-validation'):
                        recover.recover(manifest, output, True, 'current')
                    self.assertFalse(calls)
                    self.assertFalse((output / 'restore-intent.json').exists())
                    command.side_effect = None
                state = recover.recover(manifest, output, True, 'current')
                self.assertTrue(state['restored'])
                if mode == 'prepare-retry':
                    self.assertTrue((output / 'restore-prepare-compensated.json').exists())
                    self.assertTrue((output / 'restore-prepare-2-intent.json').exists())
                for name, contents in old.items():self.assertEqual((root / name).read_bytes(), contents)
                self.assertEqual(len(calls), 0 if mode == 'preavailability' else 1)
                with self.assertRaises((Refusal, FileExistsError)):
                    recover.recover(manifest, output, True, 'restored')
                self.assertEqual(len(calls), 0 if mode == 'preavailability' else 1)

    def test_mixed_state_explicit_restore_requires_terminal_and_fresh_identity(self):
        self.exercise('terminal')

    def test_completed_prepare_compensation_allows_explicit_guarded_retry(self):
        self.exercise('prepare-retry')

    def test_preavailability_restore_uses_no_recreation(self):
        self.exercise('preavailability')

    def test_unterminated_original_issuer_refuses_effects(self):
        self.exercise('unterminated')

    def test_unknown_truncation_refuses_without_writes(self):
        self.exercise('unknown')

    def test_unavailable_frontend_returns_readonly_state_and_refuses_restoration(self):
        self.exercise('unavailable')

    def test_active_only_users_are_not_overwritten_by_restoration(self):
        self.exercise('active-diverged')

    def test_timeout_with_reaped_issuer_is_still_readonly_not_a_second_recreate(self):
        self.exercise('unknown-effect')


if __name__ == '__main__':unittest.main()
