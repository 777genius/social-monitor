import json
import copy
import os
import select
import signal
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal
from frontend import check_baseline, force_once, runtime_digest, stop_owned_issuer


class FrontendTests(unittest.TestCase):
    def test_real_owned_plugin_child_cannot_hold_pipes_after_timeout_cleanup(self):
        program = ('import subprocess,sys,time; '
                   'subprocess.Popen([sys.executable,"-c","import time; print(\'ready\',flush=True); time.sleep(60)"]); '
                   'time.sleep(60)')
        with tempfile.TemporaryDirectory(prefix='TEST-owned-compose-child-') as directory:
            child = subprocess.Popen([sys.executable, '-I', '-B', '-c', program], cwd=directory,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
            try:
                self.assertTrue(select.select([child.stdout], [], [], 5)[0])
                self.assertEqual(child.stdout.readline(), b'ready\n')
                stop_owned_issuer(child)
                self.assertIsNotNone(child.returncode)
            finally:
                if child.poll() is None:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.communicate(timeout=5)

    def test_only_volatile_replace_label_is_normalized_other_labels_stay_bound(self):
        before = {'Config': {'Hostname': 'old', 'Labels': {'app-label': 'retained', 'com.docker.compose.version': '5.5.1'}},
                  'HostConfig': {'Binds': ['/source-a:/a:ro', '/source-b:/b:ro']},
                  'Mounts': [{'Destination': '/a', 'Source': '/source-a'}, {'Destination': '/b', 'Source': '/source-b'}]}
        after = copy.deepcopy(before)
        after['Config']['Hostname'] = 'new'
        after['Config']['Labels']['com.docker.compose.replace'] = 'synthetic-old-container-id'
        after['HostConfig']['Binds'].reverse()
        self.assertEqual(runtime_digest(before), runtime_digest(after))
        for label in ('app-label', 'com.docker.compose.version'):
            changed = copy.deepcopy(after)
            changed['Config']['Labels'][label] = 'changed'
            self.assertNotEqual(runtime_digest(before), runtime_digest(changed))

    def test_baseline_requires_same_image_runtime_and_three_roots(self):
        expected = {'id': 'old', 'image': 'same-image', 'pid': 1, 'startedAt': 'old', 'running': True,
                    'restarting': False, 'status': 'running', 'runtimeSha256': 'same-runtime',
                    'restartCount': 0, 'assetRoots': {'public': 'p', 'admin': 'a', 'verifier': 'v'},
                    'composeFiles': ['same-compose'], 'composeConfigHash': 'same-config-hash'}
        recreated = dict(expected, id='new', pid=2, startedAt='new')
        check_baseline(recreated, expected)
        for field, value in (('image', 'different'), ('runtimeSha256', 'different'),
                             ('assetRoots', {'public': 'different'}), ('composeFiles', ['different'])):
            with self.assertRaises(Refusal):
                check_baseline(dict(recreated, **{field: value}), expected)
        with self.assertRaises(Refusal):
            check_baseline(recreated, expected, same_process=True)

    def exercise(self, outcome):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            command = []
            class Child:
                pid = 4242
                returncode = 0
                calls = 0
                killed = False
                def communicate(self, timeout=None):
                    self.calls += 1
                    if outcome == 'timeout' and self.calls == 1:
                        raise subprocess.TimeoutExpired('synthetic', 90)
                    self.returncode = 1 if outcome == 'nonzero' else -9 if self.killed else 0
                    return b'', b''
                def kill(self):
                    self.killed = True
            child = Child()
            def launch(args, **kwargs):
                self.assertTrue((output / 'activate-intent.json').exists())
                command.extend(args)
                self.assertNotIn('DOCKER_HOST', kwargs['env'])
                self.assertTrue(kwargs['start_new_session'])
                return child
            with patch('frontend.subprocess.Popen', side_effect=launch) as spawned, patch('frontend.process_start', return_value='synthetic-start'), \
                    patch('frontend.os.killpg', side_effect=lambda *_: child.kill()):
                if outcome == 'success':
                    force_once({'frontend': {'image': 'same-image'}}, output, ['docker', 'compose'], {'id': 'before'})
                else:
                    with self.assertRaisesRegex(Refusal, 'unknown-reconcile-only'):
                        force_once({'frontend': {'image': 'same-image'}}, output, ['docker', 'compose'], {'id': 'before'})
                self.assertEqual(spawned.call_count, 1)
            self.assertEqual(command, ['docker', 'compose', '--profile', '*', 'up', '-d', '--force-recreate',
                                       '--no-deps', '--no-build', '--pull', 'never', 'frontend'])
            terminal = json.loads((output / 'activate-issuer-terminal.json').read_text())
            self.assertTrue(terminal['issuerTerminal'])
            self.assertEqual(terminal['effectKnownSuccessful'], outcome == 'success')
            self.assertEqual(child.killed, outcome == 'timeout')

    def test_success_has_one_frontend_only_issuer(self):
        self.exercise('success')

    def test_nonzero_is_unknown_with_no_second_issuer(self):
        self.exercise('nonzero')

    def test_timeout_is_unknown_and_original_issuer_is_reaped(self):
        self.exercise('timeout')

    def test_final_reap_timeout_never_returns_while_owned_issuer_is_alive(self):
        class Child:
            pid = 4242
            returncode = None
            stdout = stderr = None
            waits = 0
            def communicate(self, timeout):
                raise subprocess.TimeoutExpired('owned-fixture', timeout)
            def wait(self, timeout):
                self.waits += 1
                if self.waits < 3:
                    raise subprocess.TimeoutExpired('owned-fixture', timeout)
                self.returncode = -9
        child = Child()
        with patch('frontend.os.killpg') as kill:
            stop_owned_issuer(child)
        self.assertEqual(child.waits, 3)
        self.assertEqual(child.returncode, -9)
        kill.assert_called_once_with(4242, signal.SIGKILL)

    def test_interrupted_cleanup_also_reaps_before_return(self):
        class Child:
            pid = 4242
            returncode = None
            stdout = stderr = None
            def communicate(self, timeout):raise KeyboardInterrupt()
            def wait(self, timeout):self.returncode = -9
        child = Child()
        with patch('frontend.os.killpg'):
            try:stop_owned_issuer(child)
            except KeyboardInterrupt:pass
        self.assertEqual(child.returncode, -9)

    def test_interrupted_group_kill_reaps_under_the_callers_existing_flock(self):
        import fcntl
        for error in (InterruptedError(), KeyboardInterrupt()):
            with self.subTest(error=type(error).__name__), tempfile.TemporaryDirectory() as directory:
                lock_path = Path(directory) / 'release.lock'
                with lock_path.open('w+b') as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    testcase = self
                    class Child:
                        pid = 4242
                        returncode = None
                        waits = 0
                        def communicate(self, timeout):raise AssertionError('kill interruption precedes communicate')
                        def wait(self, timeout):
                            self.waits += 1
                            with lock_path.open('r+b') as competing:
                                with testcase.assertRaises(BlockingIOError):
                                    fcntl.flock(competing, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            if self.waits == 1:raise subprocess.TimeoutExpired('owned-fixture', timeout)
                            self.returncode = -9
                    child = Child()
                    with patch('frontend.os.killpg', side_effect=error):
                        with self.assertRaises(type(error)):stop_owned_issuer(child)
                    self.assertEqual(child.returncode, -9)
                    self.assertEqual(child.waits, 2)
