"""Exact-owner recovery and native disposable refresh supervision regressions."""
import copy
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from contract import Denied
from x_host import REFRESH_SUPERVISOR, XHost
import x_runtime_test
from x_test_support import DockerModel, OLD


@unittest.skipUnless(sys.platform == 'linux' and os.geteuid() == 0,
                     'Linux root custody fixture required')
class XHostRecovery(unittest.TestCase):
    def setUp(self):
        self.fixture = x_runtime_test.XRuntime()
        self.fixture.setUp()
        self.addCleanup(self.fixture.tearDown)
        self.engine, self.docker = self.fixture.engine, self.fixture.docker
        self.key = self.fixture.key

    def test_rollback_creation_failure_preserves_activation_override_and_owner(self):
        self.engine.activate(self.key)
        activation = self.engine.path('overrides', self.key)
        original = activation.read_bytes()
        rollback = self.engine.path('overrides', self.key + '-rollback')
        command = self.docker.command

        def fail_before_create(argv, data=None):
            if 'up' in argv:
                raise RuntimeError('synthetic failure before replacement')
            return command(argv, data)

        with patch.object(self.docker, 'command', side_effect=fail_before_create):
            with self.assertRaisesRegex(RuntimeError, 'before replacement'):
                self.engine.host.create(OLD, rollback, self.engine.admission(self.key)['compose_hash'])
        self.assertEqual(activation.read_bytes(), original)
        self.engine.host.roots(self.docker.value)
        self.assertEqual(json.loads(rollback.read_text())['services']['social-x-collector']['image'], OLD)
        with self.assertRaisesRegex(Denied, 'immutable-conflict'):
            self.engine.host.create(OLD, activation, self.engine.admission(self.key)['compose_hash'])
        self.assertEqual(activation.read_bytes(), original)

    def test_create_qualifies_the_captured_composition_before_invoking_it(self):
        actual = self.engine.host.composition()
        drifted = (actual[0], 'sha256:' + 'f' * 64)
        admission = self.engine.admission(self.key)
        with patch.object(self.engine.host, 'composition', side_effect=[drifted, actual]):
            with self.assertRaisesRegex(Denied, 'x-component-config-changed'):
                self.engine.host.create(admission['image_id'], self.engine.path('overrides', self.key),
                                        admission['compose_hash'])
        self.assertNotIn('create', self.docker.effects)

    def test_signal_failure_restores_restart_policy_for_exact_origin(self):
        policy = copy.deepcopy(self.docker.value['HostConfig']['RestartPolicy'])
        value, target = copy.deepcopy(self.docker.value), self.docker.target()
        docker = self.docker.docker
        before_signal = Mock()

        def failed_signal(*args):
            if args[0] == 'kill':
                self.docker.value['State'].update(Running=False, Status='exited', ExitCode=1)
                raise Denied('host-docker-failed')
            return docker(*args)

        with patch.object(self.docker, 'docker', side_effect=failed_signal):
            with self.assertRaisesRegex(Denied, 'host-docker-failed'):
                self.engine.host.term(target, value, policy, before_signal)
        before_signal.assert_called_once_with()
        self.assertEqual(self.docker.value['HostConfig']['RestartPolicy'], policy)
        self.assertNotIn('create', self.docker.effects)
        self.assertNotIn('start', self.docker.effects)

    def test_restart_restore_does_not_touch_a_replacement_owner(self):
        policy = copy.deepcopy(self.docker.value['HostConfig']['RestartPolicy'])
        with self.assertRaisesRegex(Denied, 'x-stop-target-drift'):
            self.engine.host.restore_restart('e' * 64, policy)
        self.assertEqual(self.docker.effects, [])


class XStopDispatch(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='TEST-x-stop-dispatch-')
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.docker = DockerModel(root, {})
        self.host = XHost(self.docker, root)
        self.target = self.docker.target()
        self.value = copy.deepcopy(self.docker.value)
        self.restart_policy = copy.deepcopy(self.value['HostConfig']['RestartPolicy'])
        self.before_signal = Mock()
        patcher = patch('x_host.WorkerHost.signal_ready', return_value=True)
        self.signal_ready = patcher.start()
        self.addCleanup(patcher.stop)

    def test_missing_signal_handler_does_not_publish_stop_intent(self):
        self.signal_ready.return_value = False
        with self.assertRaisesRegex(Denied, 'x-graceful-signal-unavailable'):
            self.host.term(self.target, self.value, self.restart_policy, self.before_signal)
        self.before_signal.assert_not_called()
        self.assertEqual(self.docker.effects, [])

    def test_process_change_after_restart_preparation_does_not_publish_stop_intent(self):
        docker = self.docker.docker

        def restarted(*args):
            result = docker(*args)
            if args[:2] == ('update', '--restart=no'):
                self.docker.value['RestartCount'] += 1
            return result

        with patch.object(self.docker, 'docker', side_effect=restarted):
            with self.assertRaisesRegex(Denied, 'x-stop-process-changed'):
                self.host.term(self.target, self.value, self.restart_policy, self.before_signal)
        self.before_signal.assert_not_called()
        self.assertNotIn('kill', self.docker.effects)
        self.assertEqual(self.docker.value['HostConfig']['RestartPolicy'], self.value['HostConfig']['RestartPolicy'])

    def test_restart_preparation_failure_does_not_publish_stop_intent(self):
        docker = self.docker.docker

        def failed_update(*args):
            if args[:2] == ('update', '--restart=no'):
                raise Denied('host-docker-failed')
            return docker(*args)

        with patch.object(self.docker, 'docker', side_effect=failed_update):
            with self.assertRaisesRegex(Denied, 'host-docker-failed'):
                self.host.term(self.target, self.value, self.restart_policy, self.before_signal)
        self.before_signal.assert_not_called()
        self.assertNotIn('kill', self.docker.effects)
        self.assertEqual(self.docker.value['HostConfig']['RestartPolicy'], self.value['HostConfig']['RestartPolicy'])

    def test_journal_failure_prevents_signal_and_restores_restart_policy(self):
        self.before_signal.side_effect = Denied('synthetic-journal-failure')
        with self.assertRaisesRegex(Denied, 'synthetic-journal-failure'):
            self.host.term(self.target, self.value, self.restart_policy, self.before_signal)
        self.before_signal.assert_called_once_with()
        self.assertNotIn('kill', self.docker.effects)
        self.assertEqual(self.docker.value['HostConfig']['RestartPolicy'], self.value['HostConfig']['RestartPolicy'])

    def test_uncertain_signal_result_publishes_intent_exactly_once_before_dispatch(self):
        docker = self.docker.docker

        def failed_signal(*args):
            if args[0] == 'kill':
                self.before_signal.assert_called_once_with()
                docker(*args)
                raise Denied('host-docker-failed')
            return docker(*args)

        with patch.object(self.docker, 'docker', side_effect=failed_signal):
            with self.assertRaisesRegex(Denied, 'host-docker-failed'):
                self.host.term(self.target, self.value, self.restart_policy, self.before_signal)
        self.before_signal.assert_called_once_with()
        self.assertEqual(self.docker.effects.count('kill'), 1)
        self.assertEqual(self.docker.value['HostConfig']['RestartPolicy'], self.value['HostConfig']['RestartPolicy'])

    def test_interrupted_preparation_restores_admitted_policy_when_retry_fails(self):
        for preflight_failure in (True, False):
            with self.subTest(preflight_failure=preflight_failure):
                # A prior controller died after restart=no, before publishing stop intent.
                self.docker.value['HostConfig']['RestartPolicy'] = {'Name': 'no', 'MaximumRetryCount': 0}
                self.value = copy.deepcopy(self.docker.value)
                self.docker.effects.clear()
                self.signal_ready.return_value = not preflight_failure
                self.before_signal = Mock(side_effect=Denied('synthetic-journal-failure'))
                reason = 'x-graceful-signal-unavailable' if preflight_failure else 'synthetic-journal-failure'
                with self.assertRaisesRegex(Denied, reason):
                    self.host.term(self.target, self.value, self.restart_policy, self.before_signal)
                self.assertEqual(self.before_signal.call_count, 0 if preflight_failure else 1)
                self.assertNotIn('kill', self.docker.effects)
                self.assertEqual(self.docker.value['HostConfig']['RestartPolicy'], self.restart_policy)

    def test_invalid_admitted_restart_policy_denies_before_runtime_effects(self):
        for policy in ({'Name': 'unexpected', 'MaximumRetryCount': 0},
                       {'Name': 'unless-stopped', 'MaximumRetryCount': True},
                       {'Name': 'on-failure', 'MaximumRetryCount': -1},
                       {'Name': 'unless-stopped'}):
            with self.subTest(policy=policy):
                with self.assertRaisesRegex(Denied, 'worker-restart-policy'):
                    self.host.term(self.target, self.value, policy, self.before_signal)
                self.before_signal.assert_not_called()
                self.assertEqual(self.docker.effects, [])


@unittest.skipUnless(sys.platform == 'linux', 'Linux process supervision required')
class XRefreshSupervision(unittest.TestCase):
    def test_timeout_denial_waits_for_foreground_guard_exit(self):
        observed = []

        class Guard:
            stdout = io.BytesIO(b'{"result":"timeout"}')

            def __enter__(self):
                return self

            def __exit__(self, *error):
                observed.append('guard-closed')

            def wait(self):
                observed.append('guard-exited')
                return 3

        with patch('x_host.subprocess.Popen', return_value=Guard()):
            with self.assertRaisesRegex(Denied, 'x-refresh-timeout'):
                XHost(None, Path('/unused')).refresh({'id': 'c' * 64}, 'fixture_handle')
        self.assertEqual(observed, ['guard-exited', 'guard-closed'])

    def execute(self, source, *, deadline=2, prefix='', wait_for_start=False):
        temporary = tempfile.TemporaryDirectory(prefix='TEST-x-refresh-')
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        package = root / 'x_collector'
        package.mkdir()
        (package / '__init__.py').write_text('')
        (package / 'session_refresh.py').write_text(source)
        if wait_for_start:
            # Synchronize fixture startup before the supervisor begins its short
            # test deadline. Actual timeout, SIGKILL and wait remain native.
            prefix += '''import pathlib,subprocess,time
native_popen = subprocess.Popen
def started_child(*args,**kwargs):
 child = native_popen(*args,**kwargs)
 startup_deadline = time.monotonic() + 5
 while time.monotonic() < startup_deadline:
  marker = pathlib.Path('child.pid')
  if marker.exists() and marker.read_text() == str(child.pid):
   return child
  if child.poll() is not None:
   break
  time.sleep(0.01)
 if child.poll() is None:
  child.kill()
 child.wait()
 raise RuntimeError('synthetic refresh did not announce startup')
subprocess.Popen = started_child
'''
        command = prefix + REFRESH_SUPERVISOR.replace('TIMEOUT_SECONDS = 45', f'TIMEOUT_SECONDS = {deadline}')
        result = subprocess.run([sys.executable, '-c', command, 'fixture_handle'],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=root, env={'PATH': '/usr/bin:/bin', 'PYTHONPATH': str(root)}, timeout=8)
        return root, result

    def test_dead_parent_binding_fails_before_maintenance_imports(self):
        fail_prctl = ('import ctypes,types\n'
            'ctypes.CDLL = lambda *args,**kwargs: types.SimpleNamespace(prctl=lambda *args:-1)\n')
        changed_parent = 'import os\nos.getppid = lambda: 0\n'
        for prefix in (fail_prctl, changed_parent):
            with self.subTest(prefix=prefix):
                root, result = self.execute('from pathlib import Path\n'
                    'Path("maintenance-imported").touch()\n', prefix=prefix)
                self.assertEqual(result.returncode, 3, result.stderr)
                self.assertEqual(json.loads(result.stdout), {'result': 'unknown'})
                self.assertFalse((root / 'maintenance-imported').exists())

    def test_abrupt_supervisor_death_stops_its_refresh_child(self):
        with tempfile.TemporaryDirectory(prefix='TEST-x-refresh-parent-') as temporary:
            root = Path(temporary)
            package = root / 'x_collector'
            package.mkdir()
            (package / '__init__.py').write_text('')
            (package / 'session_refresh.py').write_text('import os,time\n'
                'from pathlib import Path\nPath("child.pid.pending").write_text(str(os.getpid()))\n'
                'Path("child.pid.pending").replace("child.pid")\n'
                'time.sleep(10)\n')
            supervisor = subprocess.Popen([sys.executable, '-c', REFRESH_SUPERVISOR, 'fixture_handle'],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                cwd=root, env={'PATH': '/usr/bin:/bin', 'PYTHONPATH': str(root)})
            child_pid, identity = None, None

            def child_state():
                try:
                    fields = Path(f'/proc/{child_pid}/stat').read_text().rsplit(')', 1)[1].split()
                except (FileNotFoundError, ProcessLookupError):
                    return None
                return fields[0], fields[19]  # State and kernel start-time identity.

            try:
                deadline = time.monotonic() + 3
                while not (root / 'child.pid').exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                child_pid = int((root / 'child.pid').read_text())
                observed = child_state()
                self.assertIsNotNone(observed)
                identity = observed[1]
                supervisor.kill()
                self.assertEqual(supervisor.wait(timeout=2), -signal.SIGKILL)
                deadline = time.monotonic() + 2
                while time.monotonic() < deadline:
                    observed = child_state()
                    if observed is None or observed[1] != identity or observed[0] in ('Z', 'X'):
                        break
                    time.sleep(0.01)
                self.assertTrue(observed is None or observed[1] != identity or observed[0] in ('Z', 'X'),
                                'refresh child can still execute after its supervisor died')
            finally:
                if supervisor.poll() is None:
                    supervisor.kill()
                supervisor.wait(timeout=2)
                if child_pid is not None and identity is not None:
                    observed = child_state()
                    if observed and observed[1] == identity and observed[0] not in ('Z', 'X'):
                        os.kill(child_pid, signal.SIGKILL)

    def test_supervisor_preserves_only_bound_terminal_results(self):
        for status, value in ((0, 'updated'), (0, 'unchanged'), (2, 'refused')):
            with self.subTest(value=value):
                _, result = self.execute('import json,sys\n'
                    'assert sys.argv[1:] == ["--username", "fixture_handle"]\n'
                    f'print(json.dumps({{"result": "{value}"}}))\nsys.exit({status})\n')
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(json.loads(result.stdout), {'result': value})

    def test_supervisor_reaps_stalled_refresh_before_timeout_result(self):
        root, result = self.execute('import os,time\n'
            'from pathlib import Path\nPath("child.pid.pending").write_text(str(os.getpid()))\n'
            'Path("child.pid.pending").replace("child.pid")\n'
            'while True: time.sleep(1)\n', deadline=0.2, wait_for_start=True)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'result': 'timeout'})
        with self.assertRaises(ProcessLookupError):
            os.kill(int((root / 'child.pid').read_text()), 0)

    def test_closed_stdout_does_not_bypass_the_deadline_or_quiescence(self):
        root, result = self.execute('import os,time\n'
            'from pathlib import Path\nPath("child.pid.pending").write_text(str(os.getpid()))\n'
            'Path("child.pid.pending").replace("child.pid")\n'
            'os.close(1)\nwhile True: time.sleep(1)\n', deadline=0.2, wait_for_start=True)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'result': 'timeout'})
        with self.assertRaises(ProcessLookupError):
            os.kill(int((root / 'child.pid').read_text()), 0)

    def test_invalid_oversized_or_contradictory_output_is_never_a_terminal_receipt(self):
        for source in ('print("not a result")', 'print("x" * 2048)',
                       'print(\'{"result":"refused"}\')',
                       'import sys\nprint(\'{"result":"updated"}\')\nsys.exit(2)'):
            with self.subTest(source=source):
                _, result = self.execute(source)
                self.assertEqual(result.returncode, 3, result.stderr)
                self.assertEqual(json.loads(result.stdout), {'result': 'unknown'})


if __name__ == '__main__':
    unittest.main()
