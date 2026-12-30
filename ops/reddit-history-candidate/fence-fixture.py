"""Sandbox-only exercise of the exact production fence lock functions.

Only the state path and helper object are injected. This does not exercise
production admission, role lifecycle, systemd, or watchdog behaviour.
"""
import importlib.machinery
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

SOURCE = '.operator-input/usr/local/sbin/social-monitor-posts-generation-fence'
loader = importlib.machinery.SourceFileLoader('fence_fixture', SOURCE)
spec = importlib.util.spec_from_loader(loader.name, loader)
fence = importlib.util.module_from_spec(spec)
loader.exec_module(fence)


class FakeContained:
    def __init__(self, state):
        self.STATE = Path(state)

    def directory(self, path):
        self.need(path == self.STATE and path.is_dir(), 'fixture state')

    @staticmethod
    def need(condition, message):
        if not condition:
            raise ValueError(message)


class FenceFixture(unittest.TestCase):
    def test_interlock_and_rebound_refusal(self):
        self.assertEqual(os.geteuid(), 0, 'run only in isolated root container')
        with tempfile.TemporaryDirectory(prefix='synthetic-reddit-fence-') as state:
            fence.c = FakeContained(state)
            old_mask = os.umask(0o077)
            try:
                first = fence.shared_lock()
                try:
                    with self.assertRaises(BlockingIOError):
                        fence.shared_lock()
                    path = Path(state) / '.posts-once.lock'
                    path.unlink()
                    path.touch(mode=0o600)
                    with self.assertRaisesRegex(ValueError, 'rebound'):
                        fence.validate_lock(first)
                finally:
                    os.close(first)
                second = fence.shared_lock()
                os.close(second)
            finally:
                os.umask(old_mask)


if __name__ == '__main__':
    unittest.main()
