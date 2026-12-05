import json
import subprocess
import unittest
from unittest.mock import patch
from admission import Refusal
import install
from readiness import observe_recreated


class Clock:
    def __init__(self):
        self.now = 0.
        self.sleeps = []
    def read(self):
        return self.now
    def sleep(self, duration):
        self.sleeps.append(duration)
        self.now += duration


class ReadinessTests(unittest.TestCase):
    def test_delayed_copy_retries_only_reads_with_one_remaining_budget(self):
        clock = Clock(); budgets = []
        manifest = {'container': 'synthetic-fixture', 'basic': {'sha256': 'a' * 64},
                    'activeBasicStat': 'regular file:0:101:640:1'}
        def runtime(*args, run_command, **kwargs):
            run_command(['docker', 'inspect', 'synthetic-fixture'])
            return {'id': 'new'}
        def command(args, *, timeout, stage):
            budgets.append(timeout)
            self.assertLessEqual(timeout, 3 - clock.now)
            clock.now += min(.05, timeout)
            if args[1] == 'inspect' or args[3] == 'nginx':return b''
            if args[3] == 'sha256sum':
                if clock.now < .3:raise install.CommandFailure(stage, 'docker-exec-basic-sha', status=1)
                return (('a' if clock.now < .7 else 'b') * 64 + '  /etc/nginx/auth/admin.htpasswd\n').encode()
            return b'regular file:0:101:640:1\n'
        with patch.object(install, 'check_runtime', side_effect=runtime), patch.object(install, 'run', side_effect=command), \
                patch.object(install.frontend, 'force_once') as force:
            after, evidence = observe_recreated(manifest, {'id': 'old'}, 'b' * 64, timeout_seconds=3,
                                                clock=clock.read, sleep=clock.sleep)
            force.assert_not_called()
        self.assertEqual(after['id'], 'new')
        self.assertEqual(evidence['outcome'], 'ready')
        self.assertGreater(evidence['attempts'], 1)
        self.assertEqual(evidence['firstFailure']['programFamily'], 'docker-exec-basic-sha')
        self.assertEqual(evidence['firstFailure']['exitStatus'], 1)
        self.assertLess(clock.now, 3)
        self.assertLess(budgets[-1], budgets[0])

    def test_hard_runtime_drift_refuses_immediately(self):
        clock = Clock()
        with patch.object(install, 'check_runtime', side_effect=Refusal('frontend-baseline-changed')) as runtime:
            with self.assertRaises(Refusal) as caught:
                observe_recreated({}, {'id': 'old'}, 'b' * 64, clock=clock.read, sleep=clock.sleep)
        self.assertEqual(str(caught.exception), 'frontend-baseline-changed')
        self.assertEqual(caught.exception.observation['outcome'], 'refused')
        self.assertEqual(runtime.call_count, 1)
        self.assertFalse(clock.sleeps)

    def test_timeout_preserves_last_command_reason_with_one_deadline(self):
        clock = Clock()
        def runtime(*args, run_command, **kwargs):run_command(['docker', 'inspect', 'synthetic-fixture'])
        def command(args, *, timeout, stage):
            clock.now += timeout
            raise install.CommandFailure(stage, 'docker-inspect', timed_out=True)
        with patch.object(install, 'check_runtime', side_effect=runtime), patch.object(install, 'run', side_effect=command):
            with self.assertRaises(Refusal) as caught:
                observe_recreated({}, {'id': 'old'}, 'b' * 64, timeout_seconds=2, clock=clock.read, sleep=clock.sleep)
        evidence = caught.exception.observation
        self.assertEqual(evidence['outcome'], 'deadline')
        self.assertEqual(evidence['lastFailure']['programFamily'], 'docker-inspect')
        self.assertTrue(evidence['lastFailure']['timedOut'])
        self.assertEqual(clock.now, 2)

    def test_unexpected_active_users_refuse_without_waiting(self):
        clock = Clock()
        with patch.object(install, 'check_runtime', return_value={'id': 'new'}), patch.object(install, 'run'), \
                patch.object(install, 'active_basic_metadata', return_value={'sha256': 'c' * 64, 'stat': 'synthetic'}):
            with self.assertRaisesRegex(Refusal, 'active-basic-source-diverged'):
                observe_recreated({'container': 'synthetic', 'basic': {'sha256': 'a' * 64}}, {'id': 'old'},
                                   'b' * 64, clock=clock.read, sleep=clock.sleep)
        self.assertFalse(clock.sleeps)

    def test_closing_process_identity_drift_is_immediate_refusal(self):
        with patch.object(install, 'check_runtime', side_effect=[{'id': 'new', 'pid': 10}, {'id': 'new', 'pid': 11}]), \
                patch.object(install, 'run'), patch.object(install, 'active_basic_metadata', return_value={'sha256': 'b' * 64, 'stat': 'synthetic'}):
            with self.assertRaisesRegex(Refusal, 'post-observation-identity-changed'):
                observe_recreated({'container': 'synthetic', 'basic': {'sha256': 'a' * 64}, 'activeBasicStat': 'synthetic'},
                                   {'id': 'old'}, 'b' * 64)


    def test_restore_accepts_only_retained_candidate_as_transient_until_original_copy(self):
        clock = Clock()
        with patch.object(install, 'check_runtime', return_value={'id': 'restored'}), patch.object(install, 'run'), \
                patch.object(install, 'active_basic_metadata', side_effect=[
                    {'sha256':'b'*64,'stat':'synthetic'}, {'sha256':'a'*64,'stat':'synthetic'}]):
            _, result = observe_recreated({'container':'fixture','basic':{'sha256':'a'*64},'activeBasicStat':'synthetic'},
                {'id':'before'}, 'a'*64, transient_basic_digest='b'*64, clock=clock.read, sleep=clock.sleep)
        self.assertEqual(result['outcome'],'ready')
        self.assertEqual(result['attempts'],2)


    def test_restore_copy_wait_never_hides_hard_runtime_drift(self):
        clock = Clock()
        with patch.object(install, 'check_runtime', side_effect=[{'id':'new'}, Refusal('frontend-baseline-changed')]), \
                patch.object(install, 'run'), patch.object(install, 'active_basic_metadata', return_value={'sha256':'b'*64,'stat':'synthetic'}):
            with self.assertRaisesRegex(Refusal, 'frontend-baseline-changed') as caught:
                observe_recreated({'container':'fixture','basic':{'sha256':'a'*64}}, {'id':'before'}, 'a'*64,
                    transient_basic_digest='b'*64, clock=clock.read, sleep=clock.sleep)
        self.assertEqual(caught.exception.observation['attempts'],2)
        self.assertEqual(clock.sleeps,[.2])


class SafeCommandDiagnosticsTests(unittest.TestCase):
    def test_safe_outcomes_never_include_arguments_or_stderr(self):
        args = ['docker', 'exec', 'synthetic-private-marker', 'nginx', '-t']
        outcomes = [subprocess.CompletedProcess(args, 17, b'', b'synthetic-private-marker'),
                    subprocess.CompletedProcess(args, -15, b'', b'synthetic-private-marker'),
                    subprocess.TimeoutExpired(args, 2, stderr=b'synthetic-private-marker'),
                    FileNotFoundError('synthetic-private-marker')]
        failures = []
        for outcome in outcomes:
            with patch.object(install.subprocess, 'run', side_effect=outcome if isinstance(outcome, Exception) else None,
                              return_value=outcome):
                with self.assertRaises(install.CommandFailure) as caught:
                    install.run(args, timeout=2, stage='post-recreate-nginx-test')
            failure = caught.exception; failures.append(failure.safe)
            self.assertNotIn('synthetic-private-marker', str(failure) + json.dumps(failure.safe))
            self.assertEqual(failure.safe['stage'], 'post-recreate-nginx-test')
            self.assertEqual(failure.safe['programFamily'], 'docker-exec-nginx-test')
        self.assertEqual(failures[0]['exitStatus'], 17)
        self.assertEqual(failures[1]['signal'], 15)
        self.assertTrue(failures[2]['timedOut'])
        self.assertEqual(failures[3]['errorName'], 'FileNotFoundError')
