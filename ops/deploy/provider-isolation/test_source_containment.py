"""Synthetic wrapper exits only; no test database or provider is launched."""
import os
import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from source_containment import ContainmentCustody, ContainmentUnproven, TerminationState, run_contained

spec = importlib.util.spec_from_file_location('source_isolation_runner', Path(__file__).with_name('run-source-isolation-e2e.py'))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class TestDatabaseEnvironmentTests(unittest.TestCase):
    def test_required_postgres_marker_and_private_identity_travel_together(self):
        env = {'DATABASE_URL': 'synthetic-old', 'SOURCE_ISOLATION_PG_REQUIRED': '0'}
        runner.set_verified_test_database_environment(env, 'synthetic-url', Path('/tmp/TEST-synthetic'))
        self.assertEqual(env, {'DATABASE_URL': 'synthetic-url',
                               'SOURCE_ISOLATION_TEST_DATABASE_URL': 'synthetic-url',
                               'SOURCE_ISOLATION_TEST_PG_ROOT': '/tmp/TEST-synthetic',
                               'SOURCE_ISOLATION_PG_REQUIRED': '1'})


class ContainmentReceiptTests(unittest.TestCase):
    def test_only_confirmed_wrapper_exits_release_custody(self):
        with tempfile.TemporaryDirectory(prefix='TEST-source-custody-') as root:
            for code in (0, 80, 90):
                with self.subTest(code=code):
                    custody = ContainmentCustody()
                    args = [sys.executable, '-c', f'raise SystemExit({code})']
                    if code == 0:
                        run_contained(args, cwd=root, env=os.environ.copy(), timeout=5, custody=custody, termination=TerminationState())
                    else:
                        expected = subprocess.CalledProcessError if code == 80 else ContainmentUnproven
                        with self.assertRaises(expected):
                            run_contained(args, cwd=root, env=os.environ.copy(), timeout=5, custody=custody, termination=TerminationState())
                    self.assertEqual(custody.unproven, code == 90)

    def test_timeout_without_drain_receipt_retains_custody(self):
        with tempfile.TemporaryDirectory(prefix='TEST-source-custody-timeout-') as root:
            custody = ContainmentCustody()
            with self.assertRaises(ContainmentUnproven):
                run_contained([sys.executable, '-c', 'import time; time.sleep(30)'],
                              cwd=root, env=os.environ.copy(), timeout=0.3, custody=custody, termination=TerminationState(), drain_timeout=2)
            self.assertTrue(custody.unproven)

    def test_timeout_accepts_explicit_drained_cancellation_receipt(self):
        with tempfile.TemporaryDirectory(prefix='TEST-source-custody-cancel-') as root:
            custody = ContainmentCustody()
            wrapper = 'import signal,sys,time; signal.signal(signal.SIGTERM,lambda *_:sys.exit(80)); time.sleep(30)'
            with self.assertRaises(subprocess.TimeoutExpired):
                run_contained([sys.executable, '-c', wrapper], cwd=root, env=os.environ.copy(),
                              timeout=2, custody=custody, termination=TerminationState(), drain_timeout=5)
            self.assertFalse(custody.unproven)

    def test_interruption_during_spawn_retains_custody(self):
        custody = ContainmentCustody()
        with patch('source_containment.subprocess.Popen', side_effect=SystemExit('interrupted')):
            with self.assertRaises(SystemExit):
                run_contained(['synthetic'], cwd='.', env={}, timeout=1, custody=custody, termination=TerminationState())
        self.assertTrue(custody.unproven)

    def test_termination_bounds_wait_for_unresponsive_keeper(self):
        state, custody = TerminationState(), ContainmentCustody()
        state.handle(None, None)
        class StuckChild:
            def terminate(self): pass
            def wait(self, timeout): raise subprocess.TimeoutExpired('synthetic', timeout)
        started = time.monotonic()
        with patch('source_containment.subprocess.Popen', return_value=StuckChild()):
            with self.assertRaises(ContainmentUnproven):
                run_contained(['synthetic'], cwd='.', env={}, timeout=300, custody=custody,
                              termination=state, drain_timeout=0.2)
        self.assertLess(time.monotonic() - started, 2)
        self.assertTrue(custody.unproven)

    def test_first_termination_during_cleanup_does_not_skip_stop(self):
        state = TerminationState()
        def command(args, **_kwargs):
            state.handle(None, None)
            return subprocess.CompletedProcess(args, 0)
        with patch.object(runner.subprocess, 'run', side_effect=command) as run:
            runner.stop_test_cluster('synthetic-pg-ctl', '/synthetic-data', {}, '/synthetic-root')
        self.assertEqual(run.call_count, 2)
        self.assertTrue(state.requested)
        with self.assertRaises(SystemExit):
            state.check()

    def test_uncertain_cluster_status_is_not_treated_as_stopped(self):
        with patch.object(runner.subprocess, 'run', side_effect=subprocess.TimeoutExpired('synthetic', 1)):
            with self.assertRaisesRegex(RuntimeError, 'retained'):
                runner.stop_test_cluster('synthetic-pg-ctl', '/synthetic-data', {}, '/synthetic-root')

    def test_unconfirmed_prototype_start_or_containment_retains_cluster(self):
        from test_postgres_fence_prototype import PostgresFencePrototype
        for pending_start in (False, True):
            with self.subTest(pending_start=pending_start):
                class SyntheticPrototype(PostgresFencePrototype):
                    pass
                SyntheticPrototype.tmp = Mock()
                SyntheticPrototype.root = Path('/synthetic-root')
                SyntheticPrototype.started = False
                SyntheticPrototype.start_attempted = pending_start
                SyntheticPrototype.custody = ContainmentCustody()
                SyntheticPrototype.custody.unproven = not pending_start
                with patch.object(SyntheticPrototype, 'run_tool') as run:
                    SyntheticPrototype.cleanup_cluster()
                SyntheticPrototype.tmp._finalizer.detach.assert_called_once()
                SyntheticPrototype.tmp.cleanup.assert_not_called()
                run.assert_not_called()

    def test_sigterm_waits_for_wrapper_receipt_before_cleanup(self):
        with tempfile.TemporaryDirectory(prefix='TEST-source-custody-signal-') as root:
            ready, receipt = Path(root, 'ready'), Path(root, 'receipt')
            wrapper = ('import pathlib,signal,sys,time; '
                       'signal.signal(signal.SIGTERM,lambda *_:sys.exit(80)); '
                       'pathlib.Path(sys.argv[1]).write_text("ready"); time.sleep(5)')
            supervisor = ('import pathlib,signal,sys\n'
                          'from source_containment import ContainmentCustody,TerminationState,run_contained\n'
                          'state=TerminationState(); custody=ContainmentCustody()\n'
                          'signal.signal(signal.SIGTERM,state.handle)\n'
                          'try: run_contained([sys.executable,"-c",sys.argv[1],sys.argv[2]],'
                          'cwd=".",env={},timeout=10,custody=custody,termination=state)\n'
                          'finally: pathlib.Path(sys.argv[3]).write_text("unproven" if custody.unproven else "drained")\n')
            env = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parent))
            process = subprocess.Popen([sys.executable, '-c', supervisor, wrapper, str(ready), str(receipt)],
                                       cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                deadline = time.monotonic() + 5
                while not ready.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(ready.is_file())
                process.terminate()
                process.wait(timeout=5)
                self.assertEqual(receipt.read_text(), 'drained')
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)

    @unittest.skipUnless(os.environ.get('SOURCE_CONTAINMENT_CGROUP_TEST') == '1', 'requires Linux cgroup CI')
    def test_sigterm_through_real_keeper_drains_detached_descendant(self):
        self.assertEqual(sys.platform, 'linux')
        node = shutil.which('node')
        self.assertIsNotNone(node)
        root = Path(tempfile.mkdtemp(prefix='TEST-source-cgroup-signal-'))
        ready, receipt = root / 'ready', root / 'receipt'
        fixture = Path(__file__).with_name('test-cgroup-wrapper.mts')
        supervisor = ('import pathlib,signal,sys\n'
                      'from source_containment import ContainmentCustody,TerminationState,run_contained\n'
                      'state=TerminationState(); custody=ContainmentCustody()\n'
                      'signal.signal(signal.SIGTERM,state.handle)\n'
                      'try: run_contained([sys.argv[1],"--experimental-strip-types",sys.argv[2],sys.argv[3]],'
                      'cwd=sys.argv[4],env=__import__("os").environ.copy(),timeout=40,custody=custody,termination=state)\n'
                      'finally: pathlib.Path(sys.argv[5]).write_text("unproven" if custody.unproven else "drained")\n')
        env = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parent))
        process = subprocess.Popen([sys.executable, '-c', supervisor, node, str(fixture), str(root),
                                    str(runner.REPO), str(receipt)], cwd=runner.REPO, env=env)
        try:
            deadline = time.monotonic() + 15
            while not ready.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(ready.is_file(), 'synthetic cgroup descendant did not start')
            pid = int(ready.read_text())
            self.assertGreater(pid, 1)
            process.terminate()
            process.wait(timeout=35)
            self.assertEqual(receipt.read_text(), 'drained')
            stat = Path(f'/proc/{pid}/stat')
            if stat.exists():
                self.assertEqual(stat.read_text().rsplit(')', 1)[1].strip().split()[0], 'Z')
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=35)
                except subprocess.TimeoutExpired:
                    pass  # Retain the directory when cgroup closure is unproven.
            if receipt.exists() and receipt.read_text() == 'drained':
                shutil.rmtree(root)
