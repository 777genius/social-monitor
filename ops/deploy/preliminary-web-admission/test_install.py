import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal, transform
import install
from recover import classify
from test_admission import FIXTURE


def bootstrap_fixture(source_digest):
    return (f'#!/bin/sh\nset -eu\n'
            f'test "$(sha256sum /run/secrets/admin.htpasswd | cut -d " " -f1)" = {source_digest}\n'
            'install -m 600 /run/secrets/admin.htpasswd /etc/nginx/auth/admin.htpasswd\n'
            'test "$(stat -c %a /etc/nginx/auth/admin.htpasswd)" = 600\n').encode()


class InstallTests(unittest.TestCase):
    def exercise(self, mode):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            originals = {'config': FIXTURE.replace(b'/fixture/users', b'/etc/nginx/auth/admin.htpasswd'),
                         'basic': b'existing:opaque-synthetic-hash\n'}
            originals['entrypoint'] = bootstrap_fixture(install.digest(originals['basic']))
            for name, contents in {**originals, 'lock': b''}.items():
                (root / name).write_bytes(contents)
            before = {'id': 'before', 'image': 'synthetic-image', 'assetRoots': {'public': 'same', 'admin': 'same', 'verifier': 'same'}}
            manifest = {'username': 'new_test_user', 'container': 'synthetic-fixture', 'frontend': before,
                        'activeBasicStat': 'synthetic-stat',
                        **{name: {'path': str(root / name)} for name in (*originals, 'lock')}}
            manifest['basic']['sha256'] = install.digest(originals['basic'])
            commands = []
            def open_fixture(spec):
                return os.open(spec['path'], os.O_RDWR), Path(spec['path']).read_bytes()
            def run_fixture(args, input_data=None, **kwargs):
                commands.append(args)
                if mode == 'invalid' and args[-1] == '-t' and (root / 'config').read_bytes() != originals['config']:
                    raise Refusal('synthetic-candidate-invalid')
                return b''
            def runtime_fixture(*args, **kwargs):
                return dict(before, id='after') if kwargs.get('same_process') is False else before
            def force_fixture(*args, **kwargs):
                self.assertNotEqual((root / 'entrypoint').read_bytes(), originals['entrypoint'])
                self.assertTrue((root / 'basic').read_bytes().startswith(originals['basic']))
                if mode == 'unknown':
                    raise Refusal('frontend-recreate-unknown-reconcile-only')
            with patch.object(install, 'check_target'), patch.object(install, 'private_ancestry'), \
                    patch.object(install, 'open_pinned', side_effect=open_fixture), \
                    patch.object(install, 'check_runtime', side_effect=runtime_fixture), \
                    patch.object(install, 'check_active_basic') as active_check, \
                    patch.object(install, 'active_basic_metadata', side_effect=lambda *a, **k: {'sha256': install.digest((root / 'basic').read_bytes()), 'stat': 'synthetic-stat'}), \
                    patch.object(install, 'recheck_names'), \
                    patch.object(install.frontend, 'compose_prefix', return_value=['docker', 'compose']), \
                    patch.object(install.frontend, 'force_once', side_effect=force_fixture) as force, \
                    patch.object(install, 'new_basic_line', return_value=b'new_test_user:$2y$12$' + b'.' * 53 + b'\n'), \
                    patch.object(install, 'run', side_effect=run_fixture):
                if mode in ('invalid', 'unknown'):
                    with self.assertRaises(Refusal):
                        install.install(manifest, root / 'result')
                else:
                    install.install(manifest, root / 'result')
                self.assertEqual(force.call_count, 0 if mode == 'invalid' else 1)
                self.assertGreaterEqual(active_check.call_count, 1)
            if mode == 'invalid':
                for name, contents in originals.items():
                    self.assertEqual((root / name).read_bytes(), contents)
                receipt = json.loads((root / 'result' / 'receipt.json').read_text())
                self.assertIn('no-recreate', receipt['status'])
            else:
                self.assertNotEqual((root / 'config').read_bytes(), originals['config'])
                self.assertNotEqual((root / 'entrypoint').read_bytes(), originals['entrypoint'])
                self.assertTrue((root / 'basic').read_bytes().startswith(originals['basic']))
                if mode == 'unknown':
                    self.assertFalse((root / 'result' / 'receipt.json').exists())
                else:
                    receipt = json.loads((root / 'result' / 'receipt.json').read_text())
                    self.assertEqual(receipt['status'], 'recreated-awaiting-normal-origin-verification')
            self.assertEqual((root / 'result' / 'new-basic-password').stat().st_mode & 0o777, 0o600)
            self.assertFalse(any(args[-2:] == ['-s', 'reload'] for args in commands))

    def test_preavailability_validation_failure_restores_three_sources_without_recreate(self):
        self.exercise('invalid')

    def test_unknown_recreate_keeps_candidates_without_automatic_restore_or_second_force(self):
        self.exercise('unknown')

    def test_success_preserves_sources_and_reports_awaiting_normal_origin_verification(self):
        self.exercise('success')

    def test_pinned_open_refuses_symlink_parent(self):
        with tempfile.TemporaryDirectory() as directory:
            link = Path(directory) / 'alias'
            link.symlink_to(Path(directory), target_is_directory=True)
            with self.assertRaises(Refusal):
                install.private_ancestry(link)

    def test_recovery_only_accepts_exact_original_or_candidate(self):
        self.assertEqual(classify(b'before', b'before', b'after'), 'original')
        self.assertEqual(classify(b'after', b'before', b'after'), 'candidate')
        with self.assertRaises(Refusal):
            classify(b'partial', b'before', b'after')


if __name__ == '__main__':
    unittest.main()
