#!/usr/bin/env python3
"""Synthetic files only; never imports or contacts production services."""
import hashlib
import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('social_install_cascade', HERE / 'install-cascade.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class CascadeInstallationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='TEST-install-', dir=HERE)
        self.root = Path(self.temp.name)
        self.backup = self.root / 'backup'
        self.paths = [self.root / 'policy', self.root / 'router']
        self.files = []
        for index, path in enumerate(self.paths):
            old = f'old-{index}\n'.encode()
            path.write_bytes(old)
            path.chmod(0o600)
            self.files.append((path, 0o600, hashlib.sha256(old).hexdigest(), f'new-{index}\n'.encode()))

    def tearDown(self):
        self.temp.cleanup()

    def test_success_saves_prior_bytes_and_seals_the_transaction(self):
        calls = []
        installer.install(self.files, self.backup, lambda: calls.append('observed'), owner=os.geteuid())
        self.assertEqual(len(calls), 3)
        self.assertTrue((self.backup/'COMMITTED').is_file())
        self.assertFalse((self.backup/'IN_PROGRESS').exists())
        for index, path in enumerate(self.paths):
            self.assertEqual(path.read_bytes(), f'new-{index}\n'.encode())
            self.assertEqual((self.backup/f'{index}.before').read_bytes(), f'old-{index}\n'.encode())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_failed_postcheck_restores_all_sources_and_records_rollback(self):
        calls = []
        def observe():
            calls.append('observed')
            if len(calls) == 3:
                raise ValueError('synthetic postcheck failure')
        with self.assertRaisesRegex(ValueError, 'synthetic postcheck'):
            installer.install(self.files, self.backup, observe, owner=os.geteuid())
        self.assertEqual(len(calls), 4)
        self.assertTrue((self.backup/'ROLLED_BACK').is_file())
        self.assertFalse((self.backup/'COMMITTED').exists())
        self.assertFalse((self.backup/'IN_PROGRESS').exists())
        for index, path in enumerate(self.paths):
            self.assertEqual(path.read_bytes(), f'old-{index}\n'.encode())

    def test_source_drift_fails_before_backup_and_mutation(self):
        self.paths[1].write_text('changed')
        with self.assertRaisesRegex(ValueError, 'preimage mismatch'):
            installer.install(self.files, self.backup, lambda: None, owner=os.geteuid())
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.paths[0].read_bytes(), b'old-0\n')

    def test_existing_stage_collision_is_never_removed(self):
        collision = self.root / '.social-recovery-backup-0'
        collision.write_bytes(b'unrelated')
        collision.chmod(0o600)
        with self.assertRaises(FileExistsError):
            installer.install(self.files, self.backup, lambda: None, owner=os.geteuid())
        self.assertEqual(collision.read_bytes(), b'unrelated')
        self.assertEqual(self.paths[0].read_bytes(), b'old-0\n')
        self.assertTrue((self.backup/'ROLLED_BACK').is_file())

    def interrupted_fixture(self):
        import json
        self.backup.mkdir(mode=0o700)
        (self.backup/'IN_PROGRESS').write_bytes(b'cascade-v1\n')
        (self.backup/'IN_PROGRESS').chmod(0o600)
        manifest = [{'path': str(path), 'mode': mode, 'before': before,
                     'after': hashlib.sha256(after).hexdigest()}
                    for path, mode, before, after in self.files]
        (self.backup/'manifest.json').write_text(json.dumps(manifest))
        (self.backup/'manifest.json').chmod(0o600)
        for index, path in enumerate(self.paths):
            saved=self.backup/f'{index}.before'
            saved.write_bytes(path.read_bytes());saved.chmod(0o600)
        self.paths[0].write_bytes(self.files[0][3])

    def test_interrupted_mixed_cascade_is_restored_after_power_loss(self):
        self.interrupted_fixture()
        seen=[]
        installer.rollback_interrupted(self.backup,self.files,lambda:seen.append(True),owner=os.geteuid())
        self.assertEqual(seen,[True])
        self.assertTrue((self.backup/'ROLLED_BACK').exists())
        self.assertFalse((self.backup/'IN_PROGRESS').exists())
        for index,path in enumerate(self.paths):
            self.assertEqual(path.read_bytes(),f'old-{index}\n'.encode())

    def test_interrupted_unknown_source_refuses_before_any_replace(self):
        self.interrupted_fixture()
        self.paths[1].write_bytes(b'unrecognized')
        with self.assertRaisesRegex(ValueError,'recovery source unknown'):
            installer.rollback_interrupted(self.backup,self.files,lambda:None,owner=os.geteuid())
        self.assertEqual(self.paths[0].read_bytes(),self.files[0][3])
        self.assertTrue((self.backup/'IN_PROGRESS').exists())

    def test_interrupted_changed_backup_refuses_before_any_replace(self):
        self.interrupted_fixture()
        (self.backup/'0.before').write_bytes(b'wrong')
        with self.assertRaisesRegex(ValueError,'recovery backup mismatch'):
            installer.rollback_interrupted(self.backup,self.files,lambda:None,owner=os.geteuid())
        self.assertEqual(self.paths[0].read_bytes(),self.files[0][3])
        self.assertTrue((self.backup/'IN_PROGRESS').exists())

    def test_unexpected_symlink_rejected_without_following(self):
        self.paths[1].unlink()
        self.paths[1].symlink_to(self.paths[0])
        with self.assertRaises(OSError):
            installer.install(self.files, self.backup, lambda: None, owner=os.geteuid())
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.paths[0].read_bytes(), b'old-0\n')


if __name__ == '__main__':
    unittest.main()
