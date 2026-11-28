import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from contract import Denied
from exact_migration_runner import PrismaRunner

IMAGE = 'sha256:' + 'a' * 64
REVISION = 'b' * 40
NONCE = 'c' * 24
CONTAINER = 'd' * 64


class TestRunner(unittest.TestCase):
    def runner(self):
        return PrismaRunner(IMAGE, REVISION, '123', 'sm_migrate_' + 'e' * 16,
                            NONCE, '/run/postgresql', uid=40001)

    def test_executes_bounded_networkless_prisma_and_cleans_up(self):
        runner = self.runner()
        calls = []
        listings = iter(['', CONTAINER + '\n', CONTAINER + '\n', ''])

        def command(args, **kwargs):
            calls.append(args)
            if args[0] == 'ps':
                return SimpleNamespace(returncode=0, stdout=next(listings))
            if args[0] == 'inspect':
                return SimpleNamespace(returncode=0, stdout=f'{CONTAINER} {IMAGE} {NONCE}\n')
            if args[0] == 'create':
                return SimpleNamespace(returncode=0, stdout=CONTAINER + '\n')
            return SimpleNamespace(returncode=0, stdout='')

        with patch.object(runner, 'identity', return_value=(40001, 65534)), \
             patch.object(runner, 'image_identity'), patch.object(runner, 'command', side_effect=command):
            runner.run()
        args = next(row for row in calls if row[0] == 'create')
        self.assertEqual(args[args.index('--network') + 1], 'none')
        self.assertIn('--read-only', args)
        self.assertEqual(args[args.index('--user') + 1], '40001:65534')
        self.assertEqual(args[-5:], ['/app/node_modules/prisma/build/index.js', 'migrate',
                                     'deploy', '--schema', 'prisma/schema.prisma'])
        self.assertIn(['rm', '-f', CONTAINER], calls)
        self.assertIn(['start', '--attach', CONTAINER], calls)

    def test_timeout_still_cleans_owned_container_and_stays_uncertain(self):
        runner = self.runner()
        listings = iter(['', CONTAINER + '\n', CONTAINER + '\n', ''])
        calls = []

        def command(args, **kwargs):
            calls.append(args)
            if args[0] == 'ps':
                return SimpleNamespace(returncode=0, stdout=next(listings))
            if args[0] == 'create':
                return SimpleNamespace(returncode=0, stdout=CONTAINER + '\n')
            if args[0] == 'start':
                raise subprocess.TimeoutExpired(args, 1)
            if args[0] == 'inspect':
                return SimpleNamespace(returncode=0, stdout=f'{CONTAINER} {IMAGE} {NONCE}\n')
            return SimpleNamespace(returncode=0, stdout='')

        with patch.object(runner, 'identity', return_value=(40001, 65534)), \
             patch.object(runner, 'image_identity'), patch.object(runner, 'command', side_effect=command), \
             self.assertRaises(subprocess.TimeoutExpired):
            runner.run(timeout=1)
        self.assertIn(['rm', '-f', CONTAINER], calls)

    def test_uncertain_create_never_starts_the_container(self):
        runner = self.runner()
        listings = iter(['', '', ''])
        calls = []

        def command(args, **kwargs):
            calls.append(args)
            if args[0] == 'ps':
                return SimpleNamespace(returncode=0, stdout=next(listings))
            if args[0] == 'create':
                raise subprocess.TimeoutExpired(args, 1)
            raise AssertionError(args)

        with patch.object(runner, 'identity', return_value=(40001, 65534)), \
             patch.object(runner, 'image_identity'), patch.object(runner, 'command', side_effect=command), \
             self.assertRaises(subprocess.TimeoutExpired):
            runner.run(timeout=1)
        self.assertFalse(any(row[0] == 'start' for row in calls))

    def test_foreign_container_is_never_removed(self):
        runner = self.runner()
        calls = []

        def command(args, **kwargs):
            calls.append(args)
            if args[0] == 'ps':
                return SimpleNamespace(returncode=0, stdout=CONTAINER + '\n')
            return SimpleNamespace(returncode=0, stdout=f'{CONTAINER} {IMAGE} foreign\n')

        with patch.object(runner, 'command', side_effect=command), self.assertRaises(Denied):
            runner.cleanup()
        self.assertFalse(any(row[0] == 'rm' for row in calls))

    def test_bad_socket_mount_or_role_is_refused(self):
        with self.assertRaises(Denied):
            PrismaRunner(IMAGE, REVISION, '123', 'nobody', NONCE, '/run/postgresql', uid=40001)
        with self.assertRaises(Denied):
            PrismaRunner(IMAGE, REVISION, '123', 'sm_migrate_' + 'e' * 16,
                         NONCE, '/run/postgresql,readonly=false', uid=40001)


if __name__ == '__main__':
    unittest.main()
