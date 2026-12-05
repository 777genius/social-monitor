"""Kernel credential witness, synthetic Docker transport; no live exec or services."""
import unittest
from unittest.mock import Mock
from contract import Denied
from operator_probe import pid1_credentials, worker_capability
from backend_probe_test import Runner, ID, IMAGE


def status(uid='1000', gid='1000'):
    return (f'Name:\tMainThread\nPid:\t1\nTgid:\t1\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n'
            f'Gid:\t{gid}\t{gid}\t{gid}\t{gid}\nNoNewPrivs:\t1\n').encode()


class CredentialTests(unittest.TestCase):
    def test_single_kernel_context_overrides_root_config_without_uid_guess_or_retry(self):
        for uid, gid in (('1000', '1000'), ('1000', '1001'), ('0', '0')):
            with self.subTest(uid=uid, gid=gid):
                runner = Runner(); runner.value['State']['Running'] = True
                runner.value['Config']['User'] = '0:0'
                runner.credentials = status(uid, gid)
                old = runner.run; witnesses = []
                def run(argv, **kwargs):
                    if '/bin/sh' in argv or 'sha256sum' in argv:
                        witnesses.append(argv)
                        # The real default-root /proc/exe denial: no user guess/fallback.
                        if '--user' not in argv or argv[argv.index('--user')+1] != uid+':'+gid:
                            raise Denied('operator-command-status')
                    return old(argv, **kwargs)
                runner.run = run
                config = Mock(); config.core = {'project': 'test-project'}
                self.assertTrue(worker_capability(config, runner, {'container_id': ID, 'image_id': IMAGE})['supported'])
                self.assertEqual(len(witnesses), 2)
                self.assertEqual([a[a.index('--user')+1] for a in witnesses], [uid+':'+gid]*2)
                self.assertEqual(sum('/proc/1/status' in a for a in runner.calls), 2)
                config.recheck.assert_called(); self.assertEqual(config.recheck.call_count, 2)

    def test_malformed_ambiguous_or_unsafe_metadata_refuses(self):
        good = status()
        mutations = [b'', good+b'Uid:\t1000 1000 1000 1000\n', good.replace(b'Pid:\t1', b'Pid:\t2'),
            good.replace(b'Tgid:\t1', b'Tgid:\t2'), good.replace(b'1000\t1000\t1000\t1000', b'1000 0 1000 1000'),
            good.replace(b'Uid:', b'Unknown:'), good.replace(b'1000', b'-1'), good.replace(b'1000', b'+1'),
            good.replace(b'1000', b'01000'), good.replace(b'1000', b'4294967295'),
            good.replace(b'1000\t1000\t1000\t1000', b'1000 1000 1000'), b'\xff', b'x'*16385]
        for value in mutations:
            with self.subTest(value=value[:30]), self.assertRaisesRegex(Denied, 'worker-process-credentials'):
                pid1_credentials(value)

    def test_credential_or_lifecycle_race_refuses_without_context_retry(self):
        for fault in ('uid', 'gid', 'lifecycle'):
            runner = Runner(); runner.value['State']['Running'] = True
            original = runner.run; reads = 0; witnesses = []
            def run(argv, **kwargs):
                nonlocal reads
                if '/bin/sh' in argv: witnesses.append(argv)
                if '/proc/1/status' in argv:
                    reads += 1
                    if reads == 2:
                        if fault == 'lifecycle': runner.value['State']['StartedAt'] = '2026-11-10T00:00:01Z'
                        else: return status('1001' if fault == 'uid' else '1000', '1001' if fault == 'gid' else '1000')
                return original(argv, **kwargs)
            runner.run = run; config = Mock(); config.core = {'project': 'test-project'}
            with self.subTest(fault=fault), self.assertRaisesRegex(Denied, 'worker-capability-(?:credentials-)?race'):
                worker_capability(config, runner, {'container_id': ID, 'image_id': IMAGE})
            self.assertEqual(len(witnesses), 1)

    def test_permission_failure_in_derived_context_never_falls_back(self):
        runner = Runner(); runner.value['State']['Running'] = True
        original = runner.run; attempts = []
        def run(argv, **kwargs):
            if '/bin/sh' in argv:
                attempts.append(argv); raise Denied('operator-command-status')
            return original(argv, **kwargs)
        runner.run = run; config = Mock(); config.core = {'project': 'test-project'}
        with self.assertRaisesRegex(Denied, 'operator-command-status'):
            worker_capability(config, runner, {'container_id': ID, 'image_id': IMAGE})
        self.assertEqual(len(attempts), 1)
        self.assertIn('1000:1000', attempts[0])


if __name__ == '__main__': unittest.main()
