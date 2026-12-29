#!/usr/bin/env python3
"""Crash tests use isolated test roots and synthetic content only."""
import fcntl
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('synthetic-cascade-journal.py')
NAMES = ('router', 'policy', 'admission', 'bootstrap', 'physical', 'stage')
MODES = {'router': 0o755, 'policy': 0o755, 'admission': 0o600,
         'bootstrap': 0o644, 'physical': 0o644, 'stage': 0o755}


class CascadeJournalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='TEST-cascade-journal-', dir='/tmp')
        self.root = Path(self.tmp.name)
        for folder in ('live', 'candidate'):
            (self.root / folder).mkdir(mode=0o700)
            for name in NAMES:
                path = self.root / folder / name
                path.write_bytes((folder + ':' + name + '\n').encode())
                path.chmod(MODES[name])
        (self.root / 'lock').touch(mode=0o600)

    def tearDown(self):
        self.tmp.cleanup()

    def command(self, operation, interrupt=0):
        return subprocess.run([sys.executable, '-B', str(SCRIPT), operation, str(self.root), str(interrupt)],
                              capture_output=True, timeout=10)

    def live(self):
        return {name: (self.root / 'live' / name).read_bytes() for name in NAMES}

    def assert_live_modes(self):
        self.assertEqual({name: (self.root / 'live' / name).stat().st_mode & 0o777 for name in NAMES}, MODES)

    def test_install_and_restart_recovery_after_each_published_file(self):
        # A fresh fixture per cut models a crash before a later replace.
        before = self.live()
        for step in range(1, 2 * len(NAMES) + 2):
            with self.subTest(step=step):
                self.assertEqual(self.command('install', step).returncode, 90)
                self.assertTrue((self.root / 'active').exists())
                self.assertEqual(self.command('recover').returncode, 0)
                self.assertEqual(self.live(), before)
                self.assert_live_modes()
                self.assertEqual(sorted(path.name for path in (self.root / 'live').iterdir()), sorted(NAMES))
                self.assertEqual(self.command('recover').returncode, 0)
                # Each transaction must start with a new private journal.
                for item in (self.root / 'journal').iterdir():
                    item.unlink()
                (self.root / 'journal').rmdir()

    def test_recovery_can_be_interrupted_and_resumed(self):
        before = self.live()
        self.assertEqual(self.command('install', 5).returncode, 90)
        self.assertEqual(self.command('recover', 2).returncode, 90)
        self.assertTrue((self.root / 'active').exists())
        self.assertEqual(self.command('recover').returncode, 0)
        self.assertEqual(self.live(), before)

    def test_recovery_resumes_when_interrupted_before_replace(self):
        before = self.live()
        self.assertEqual(self.command('install', 6).returncode, 90)
        self.assertEqual(self.command('recover', 7).returncode, 90)
        self.assertTrue((self.root / 'active').exists())
        self.assertEqual(self.command('recover').returncode, 0)
        self.assertEqual(self.live(), before)

    def test_tamper_refuses_without_removing_marker(self):
        self.assertEqual(self.command('install', 2).returncode, 90)
        (self.root / 'live' / 'router').write_bytes(b'unknown generation\n')
        result = self.command('recover')
        self.assertEqual(result.returncode, 78)
        self.assertIn(b'unexpected live generation', result.stderr)
        self.assertTrue((self.root / 'active').exists())

    def test_widened_admission_mode_refuses_without_removing_marker(self):
        self.assertEqual(self.command('install', 2).returncode, 90)
        (self.root / 'live' / 'admission').chmod(0o644)
        result = self.command('recover')
        self.assertEqual(result.returncode, 78)
        self.assertIn(b'unsafe fixture file', result.stderr)
        self.assertTrue((self.root / 'active').exists())

    def test_busy_lock_refuses(self):
        with (self.root / 'lock').open('r+b') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.command('install').returncode, 78)
        self.assertFalse((self.root / 'active').exists())

    def test_complete_install(self):
        self.assertEqual(self.command('install').returncode, 0)
        self.assertFalse((self.root / 'active').exists())
        self.assertEqual(self.live(), {n: (self.root / 'candidate' / n).read_bytes() for n in NAMES})
        self.assert_live_modes()


if __name__ == '__main__':
    unittest.main()
