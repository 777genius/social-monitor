"""Durable controller recovery with explicitly synthetic host/ownership boundaries.

These portable tests execute the real journal, receipt and cohort-fence code.
They do not qualify native locks, Docker, operating-system root or X sessions.
"""
import copy
from contextlib import contextmanager
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from contract import Denied, GRAMMAR, atomic, digest, parse, read_json
from controller import Controller
from x_controller import XRelease, refresh_closed
from x_host import SERVICE
from x_retention_test import Docker
from x_test_support import ATTEMPT, NEW_ID, OLD, OLD_ID, RUN, SHA


class SyntheticHost:
    def __init__(self, admission, snapshot):
        self.admission, self.non_targets = admission, snapshot
        self.target = {'id': NEW_ID, 'image': admission['image_id'], 'running': True,
                       'started': '2026-01-01T00:00:01Z', 'service': SERVICE, 'project': 'fixture-project'}
        self.value = {'Id': NEW_ID, 'HostConfig': {'RestartPolicy': admission['restart_policy']},
                      'State': {'Running': True, 'StartedAt': self.target['started']},
                      'RestartCount': 0, 'ExecIDs': []}
        self.ready_state = True
        self.fail_ready_after_refresh = False
        self.refresh_error = None
        self.refresh_result = 'updated'
        self.refresh_calls = []
        self.ownership_calls = []
        self.busy = False

    def snapshot(self, complete=True):
        return copy.deepcopy(self.non_targets), copy.deepcopy(self.target)

    def inspect(self, target): return copy.deepcopy(self.value)
    def roots(self, value): pass
    def compose_fingerprint(self): return self.admission['compose_hash']
    def runtime_policy(self, value): return self.admission['runtime_sha256']
    def database(self, value): return self.admission['database']
    def ready(self, target, image): return self.ready_state

    @contextmanager
    def ownership(self, database=None, exclusive=False):
        self.ownership_calls.append((database, exclusive))
        if self.busy:
            raise Denied('fixture-ownership-busy')
        yield lambda: None

    def refresh(self, target, username):
        self.refresh_calls.append((target['id'], username))
        if self.refresh_error:
            raise self.refresh_error
        if self.fail_ready_after_refresh:
            self.ready_state = False
        return self.refresh_result


class XRecovery(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='TEST-x-recovery-')
        self.addCleanup(self.temp.cleanup)
        state = Path(self.temp.name)
        self.core = Controller({'state': str(state), 'inbox': str(state / 'inbox')}, None)
        self.engine = XRelease(self.core)
        for family in ('admissions', 'transactions', 'receipts', 'refresh', 'refresh-reconciliations',
                       'release-reconciliations'):
            (state / 'x' / family).mkdir(parents=True)
        self.key, self.intent = SHA + '-' + RUN, '456'
        self.snapshot = {'api': {'id': 'fixture-api'}, 'worker': {'id': 'fixture-worker'}}
        self.admission = {'sha': SHA, 'ci_run_id': RUN, 'ci_run_attempt': ATTEMPT,
            'image_id': 'sha256:' + 'a' * 64, 'previous_image_id': OLD,
            'previous_container_id': OLD_ID, 'archive_sha256': 'sha256:' + 'c' * 64,
            'database': {'relative': 'fixture.db', 'device': 1, 'inode': 2},
            'runtime_sha256': 'sha256:' + 'e' * 64, 'snapshot_sha256': digest(self.snapshot),
            'compose_hash': 'sha256:' + 'f' * 64,
            'restart_policy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0}}
        self.tx = {'admission': self.admission, 'direction': 'activate', 'phase': 'finished',
            'outcome': 'activated', 'origin_id': OLD_ID, 'created_id': NEW_ID, 'started_at_ns': 123456789}
        receipt = {'schema': 'social-monitor-x-release-receipt-v1', **self.admission,
            'admission_sha256': digest(self.admission), 'outcome': 'activated', 'scope': [SERVICE],
            'container_id': NEW_ID, 'started_at_ns': 123456789, 'active_image_id': self.admission['image_id']}
        atomic(self.engine.path('admissions', self.key), self.admission, immutable=True)
        atomic(self.engine.path('transactions', self.key), self.tx)
        atomic(self.engine.path('receipts', self.key), receipt, immutable=True)
        self.host = SyntheticHost(self.admission, self.snapshot)
        self.engine.host = self.host
        self.refresh_path = self.engine.path('refresh', self.key + '-' + self.intent)
        self.resolution_path = self.engine.path('refresh-reconciliations', self.key + '-' + self.intent)

    def unknown_refresh(self):
        self.host.refresh_error = Denied('x-refresh-timeout')
        with self.assertRaisesRegex(Denied, 'x-refresh-timeout'):
            self.engine.refresh(self.key, 'fixture_handle', self.intent)
        self.host.refresh_error = None
        self.assertEqual(read_json(self.refresh_path)['phase'], 'intent')
        return self.refresh_path.read_bytes()

    @contextmanager
    def original_activation(self):
        """Qualified bytes/host are synthetic; journal and tag ownership stay real."""
        self.admission['artifact'] = {'policy': 'synthetic-qualified-artifact'}
        atomic(self.engine.path('admissions', self.key), self.admission)
        self.engine.path('transactions', self.key).unlink()
        self.engine.path('receipts', self.key).unlink()
        self.host.target.update(id=OLD_ID, image=OLD)
        self.host.value['Id'] = OLD_ID
        self.host.model_matches = Mock()
        self.host.restart_policy = Mock()
        self.host.create = Mock(side_effect=AssertionError('original owner must not be recreated'))
        self.core.host = Docker(self.engine.root)
        self.core.host.import_image = Mock()
        with patch.object(self.engine, 'authority', return_value=self.admission['artifact']), \
                patch.object(self.engine, 'archive', return_value={}):
            yield

    def test_definite_pre_signal_refusal_keeps_prepared_and_can_preserve_original(self):
        def refuse_before_signal(target, value, restart_policy, before_signal):
            raise Denied('x-graceful-signal-unavailable')
        self.host.term = Mock(side_effect=refuse_before_signal)
        with self.original_activation():
            with self.assertRaisesRegex(Denied, 'x-graceful-signal-unavailable'):
                self.engine.activate(self.key)
            self.assertEqual(read_json(self.engine.path('transactions', self.key))['phase'], 'prepared')
            receipt = self.engine.activate(self.key, rollback=True)
            self.assertEqual((receipt['outcome'], receipt['container_id']), ('rolled-back', OLD_ID))
            self.assertEqual(self.host.term.call_count, 1)
            self.host.create.assert_not_called()
            self.host.restart_policy.assert_called_once_with(self.host.target, self.admission['restart_policy'])
            self.core.exclusive('cohort-' + 'f' * 40 + '-999')

    def test_uncertain_signal_dispatch_keeps_stop_intent_and_never_reports_preservation(self):
        def uncertain_signal(target, value, restart_policy, before_signal):
            before_signal()
            raise Denied('host-docker-failed')
        self.host.term = Mock(side_effect=uncertain_signal)
        with self.original_activation():
            with self.assertRaisesRegex(Denied, 'host-docker-failed'):
                self.engine.activate(self.key)
            self.assertEqual(read_json(self.engine.path('transactions', self.key))['phase'], 'stop-intent')
            self.assertEqual(self.engine.activate(self.key, rollback=True)['phase'], 'draining')
            self.assertEqual(self.engine.recover(self.key)['phase'], 'draining')
            self.assertEqual(self.host.term.call_count, 1)
            self.host.create.assert_not_called()
            self.assertFalse(self.engine.path('receipts', self.key + '-rollback').exists())
            with self.assertRaisesRegex(Denied, 'unfinished-x-release'):
                self.core.exclusive('cohort-' + 'f' * 40 + '-999')

    def test_refresh_result_survives_failed_readiness_and_retry_only_requalifies(self):
        self.host.fail_ready_after_refresh = True
        with self.assertRaisesRegex(Denied, 'x-not-qualified-active'):
            self.engine.refresh(self.key, 'fixture_handle', self.intent)
        stored = read_json(self.refresh_path)
        self.assertEqual((stored['phase'], stored['result']), ('applied', 'updated'))
        self.assertTrue(refresh_closed(self.refresh_path))
        self.assertEqual(self.host.refresh_calls, [(NEW_ID, 'fixture_handle')])

        self.host.ready_state = True
        self.host.fail_ready_after_refresh = False
        finished = self.engine.refresh(self.key, 'fixture_handle', self.intent)
        self.assertEqual((finished['phase'], finished['result']), ('finished', 'updated'))
        self.assertEqual(self.host.refresh_calls, [(NEW_ID, 'fixture_handle')])
        self.assertEqual(self.engine.refresh(self.key, 'fixture_handle', self.intent), finished)
        self.assertEqual(self.host.refresh_calls, [(NEW_ID, 'fixture_handle')])

    def test_completed_intent_cannot_be_rebound_to_another_handle(self):
        self.engine.refresh(self.key, 'fixture_handle', self.intent)
        before = self.refresh_path.read_bytes()
        with self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
            self.engine.refresh(self.key, 'another_fixture', self.intent)
        self.assertEqual(self.refresh_path.read_bytes(), before)
        self.assertEqual(self.host.refresh_calls, [(NEW_ID, 'fixture_handle')])

    def test_failed_candidate_can_rollback_without_claiming_a_graceful_stop(self):
        path = self.engine.path('transactions', self.key)
        atomic(path, {**self.tx, 'phase': 'start-intent', 'outcome': None})
        self.engine.path('receipts', self.key).unlink()
        self.host.target['running'] = False
        self.host.value['State'].update(Running=False, Status='exited', ExitCode=1)
        self.host.model_matches = Mock()
        self.host.created_after = Mock()
        self.host.term = Mock(side_effect=AssertionError('an exited candidate needs no signal'))
        self.core.host = Docker(self.engine.root)
        restored = '6' * 64
        lifecycle = []
        def restart(target, policy):
            self.host.value['HostConfig']['RestartPolicy'] = copy.deepcopy(policy)
        def create(image, override, compose_hash):
            lifecycle.append(('create', image))
            self.assertEqual(read_json(path)['phase'], 'create-intent')
            self.host.target.update(id=restored, image=image, running=False, started='0001-01-01T00:00:00Z')
            self.host.value.update(Id=restored, RestartCount=0)
            self.host.value['State'].update(Running=False, Status='created', ExitCode=0,
                                           StartedAt=self.host.target['started'])
        ordinary_docker = self.core.host.docker
        def docker(*args):
            if args == ('start', restored):
                lifecycle.append(('start', restored))
                self.host.target.update(running=True, started='2026-01-01T00:00:02Z')
                self.host.value['State'].update(Running=True, Status='running', StartedAt=self.host.target['started'])
                return b''
            return ordinary_docker(*args)
        self.core.host.docker = docker
        self.host.restart_policy = restart
        self.host.create = create
        self.host.ready = lambda target, image: target['running'] and target['image'] == image
        receipt = self.engine.activate(self.key, rollback=True)
        self.assertEqual((receipt['outcome'], receipt['active_image_id'], receipt['container_id']),
                         ('rolled-back', OLD, restored))
        self.assertEqual(lifecycle, [('create', OLD), ('start', restored)])
        self.host.term.assert_not_called()
        self.assertNotIn('stop_process', read_json(path))
        self.core.exclusive('cohort-' + 'f' * 40 + '-999')

    def test_pending_candidate_stop_with_nonzero_exit_remains_fenced(self):
        path = self.engine.path('transactions', self.key)
        process = {'started_at': self.host.value['State']['StartedAt'], 'restart_count': 0}
        atomic(path, {**self.tx, 'direction': 'rollback', 'phase': 'stop-intent',
                      'origin_id': NEW_ID, 'outcome': None, 'stop_process': process})
        self.host.target['running'] = False
        self.host.value['State'].update(Running=False, Status='exited', ExitCode=1)
        self.host.restore_restart = Mock()
        self.host.create = Mock()
        with self.assertRaisesRegex(Denied, 'x-graceful-stop-unproved'):
            self.engine.recover(self.key)
        self.assertEqual(read_json(path)['phase'], 'stop-intent')
        self.host.create.assert_not_called()
        with self.assertRaisesRegex(Denied, 'unfinished-x-release'):
            self.core.exclusive('cohort-' + 'f' * 40 + '-999')

    def test_non_target_change_during_preparation_denies_before_signal_intent(self):
        signals = []
        def term(target, value, restart_policy, before_signal):
            before_signal()
            signals.append(target['id'])
        self.host.term = term
        with self.original_activation():
            self.core.host.import_image.side_effect = lambda *args: self.host.non_targets.update(api={'id': 'restarted-api'})
            with self.assertRaisesRegex(Denied, 'x-non-target-changed'):
                self.engine.activate(self.key)
            tx = read_json(self.engine.path('transactions', self.key))
            self.assertEqual(tx['phase'], 'prepared')
            self.assertNotIn('stop_process', tx)
            self.assertEqual(signals, [])

    def test_pending_stop_cannot_be_completed_by_a_later_process_generation(self):
        def uncertain_signal(target, value, restart_policy, before_signal):
            before_signal()
            raise Denied('host-docker-failed')
        self.host.term = uncertain_signal
        with self.original_activation():
            with self.assertRaisesRegex(Denied, 'host-docker-failed'):
                self.engine.activate(self.key)
            self.host.target.update(running=False, started='2026-01-01T00:00:09Z')
            self.host.value['State'].update(Running=False, Status='exited', ExitCode=0,
                                           StartedAt=self.host.target['started'])
            self.host.value['RestartCount'] = 1
            with self.assertRaisesRegex(Denied, 'x-stop-process-changed'):
                self.engine.recover(self.key)
            self.host.create.assert_not_called()

    def test_final_receipt_cannot_use_readiness_from_a_restarted_process(self):
        path = self.engine.path('transactions', self.key)
        tx = {**self.tx, 'phase': 'start-intent', 'outcome': None}
        atomic(path, tx)
        self.engine.path('receipts', self.key).unlink()
        target = copy.deepcopy(self.host.target)
        def ready_then_restart(target, image):
            self.host.target['started'] = '2026-01-01T00:00:09Z'
            self.host.value['State']['StartedAt'] = self.host.target['started']
            self.host.value['RestartCount'] = 1
            return True
        self.host.ready = ready_then_restart
        with self.assertRaisesRegex(Denied, 'x-finish-target-changed'):
            self.engine.finish(self.key, self.admission, tx, target, False)
        self.assertEqual(read_json(path)['phase'], 'start-intent')
        self.assertFalse(self.engine.path('receipts', self.key).exists())

    def test_real_forward_preparation_can_be_abandoned_after_non_target_drift(self):
        def refuse(target, value, policy, before_signal):
            raise Denied('x-graceful-signal-unavailable')
        self.host.term = Mock(side_effect=refuse)
        with self.original_activation():
            with self.assertRaisesRegex(Denied, 'x-graceful-signal-unavailable'):
                self.engine.activate(self.key)
            journal = self.engine.path('transactions', self.key).read_bytes()
            self.host.non_targets['api'] = {'id': 'restarted-api'}
            with self.assertRaisesRegex(Denied, 'x-rollback-window-closed'):
                self.engine.activate(self.key, rollback=True)
            with patch('x_abandonment.os.geteuid', return_value=0):
                disposition = self.engine.reconcile_preparation(self.key)
            self.assertEqual(disposition['disposition'], 'abandoned-preparation')
            self.assertEqual(self.engine.path('transactions', self.key).read_bytes(), journal)
            self.core.exclusive('cohort-' + 'f' * 40 + '-999')
            with self.assertRaisesRegex(Denied, 'x-release-abandoned'):
                self.engine.recover(self.key)
            self.assertEqual(self.host.term.call_count, 1)
            self.host.create.assert_not_called()

    def test_signal_callback_rejects_generation_change_between_snapshot_and_inspect(self):
        signals = []
        ordinary_inspect = self.host.inspect
        def mismatched_inspect(target):
            inspected = ordinary_inspect(target)
            inspected['State']['StartedAt'] = '2026-01-01T00:00:09Z'
            inspected['RestartCount'] = 1
            return inspected
        def term(target, value, policy, before_signal):
            self.host.inspect = mismatched_inspect
            before_signal()
            signals.append(target['id'])
        self.host.term = term
        with self.original_activation():
            with self.assertRaisesRegex(Denied, 'x-stop-process-changed'):
                self.engine.activate(self.key)
            journal = read_json(self.engine.path('transactions', self.key))
            self.assertEqual(journal['phase'], 'prepared')
            self.assertNotIn('stop_process', journal)
            self.assertEqual(signals, [])

    def test_stopped_journal_rechecks_the_recorded_generation_before_recreate(self):
        path = self.engine.path('transactions', self.key)
        tx = {**self.tx, 'direction': 'rollback', 'phase': 'stopped', 'origin_id': NEW_ID,
              'outcome': None, 'stop_process': {'started_at': self.host.target['started'], 'restart_count': 0}}
        atomic(path, tx)
        self.host.target.update(running=False, started='2026-01-01T00:00:09Z')
        self.host.value['State'].update(Running=False, Status='exited', ExitCode=0,
                                       StartedAt=self.host.target['started'])
        self.host.value['RestartCount'] = 1
        self.host.create = Mock()
        with self.assertRaisesRegex(Denied, 'x-stop-process-changed'):
            self.engine.recover(self.key)
        self.host.create.assert_not_called()
        self.assertEqual(read_json(path)['phase'], 'stopped')

    def test_unknown_result_fences_same_and_new_intents_and_unrelated_releases(self):
        before = self.unknown_refresh()
        self.assertFalse(refresh_closed(self.refresh_path))
        for intent in (self.intent, '457'):
            with self.subTest(intent=intent), self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
                self.engine.refresh(self.key, 'fixture_handle', intent)
        with self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
            self.core.exclusive('cohort-' + 'f' * 40 + '-999')
        self.assertEqual(self.refresh_path.read_bytes(), before)
        self.assertEqual(self.host.refresh_calls, [(NEW_ID, 'fixture_handle')])

    def test_reconciliation_requires_root_without_altering_unknown_intent(self):
        before = self.unknown_refresh()
        with patch('x_controller.os.geteuid', return_value=1000), \
                self.assertRaisesRegex(Denied, 'x-reconciliation-root'):
            self.engine.reconcile_refresh(self.key, self.intent)
        self.assertEqual(self.refresh_path.read_bytes(), before)
        self.assertFalse(self.resolution_path.exists())

    def test_reconciliation_refuses_missing_and_active_exec_inventory(self):
        before = self.unknown_refresh()
        for execs in ('missing', ['fixture-active-exec'], 'unknown'):
            self.host.value.pop('ExecIDs', None)
            if execs != 'missing': self.host.value['ExecIDs'] = execs
            with self.subTest(execs=execs), patch('x_controller.os.geteuid', return_value=0), \
                    self.assertRaisesRegex(Denied, 'x-refresh-still-running'):
                self.engine.reconcile_refresh(self.key, self.intent)
            self.assertFalse(self.resolution_path.exists())
            self.assertEqual(self.refresh_path.read_bytes(), before)
        self.assertEqual(self.host.refresh_calls, [(NEW_ID, 'fixture_handle')])
        self.assertTrue(all(exclusive and database == self.admission['database']
                            for database, exclusive in self.host.ownership_calls[1:]))

    def test_reconciliation_cannot_bypass_unavailable_native_ownership(self):
        before = self.unknown_refresh()
        self.host.busy = True
        with patch('x_controller.os.geteuid', return_value=0), \
                self.assertRaisesRegex(Denied, 'fixture-ownership-busy'):
            self.engine.reconcile_refresh(self.key, self.intent)
        self.assertEqual(self.refresh_path.read_bytes(), before)
        self.assertFalse(self.resolution_path.exists())

    def test_reconciliation_preserves_unknown_intent_and_never_authorizes_its_replay(self):
        before = self.unknown_refresh()
        with patch('x_controller.os.geteuid', return_value=0):
            resolution = self.engine.reconcile_refresh(self.key, self.intent)
            self.assertEqual(self.engine.reconcile_refresh(self.key, self.intent), resolution)
        self.assertEqual(resolution['disposition'], 'abandoned-unknown')
        self.assertEqual(resolution['intent_sha256'], digest(read_json(self.refresh_path)))
        self.assertEqual(self.refresh_path.read_bytes(), before)
        self.assertTrue(refresh_closed(self.refresh_path))
        self.core.exclusive('cohort-' + 'f' * 40 + '-999')
        with self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
            self.engine.refresh(self.key, 'fixture_handle', self.intent)
        self.assertEqual(self.host.refresh_calls, [(NEW_ID, 'fixture_handle')])
        self.assertEqual(self.refresh_path.read_bytes(), before)

    def test_foreign_reconciliation_receipt_does_not_release_the_fence(self):
        self.unknown_refresh()
        with patch('x_controller.os.geteuid', return_value=0):
            resolution = self.engine.reconcile_refresh(self.key, self.intent)
        for change in ({'intent_sha256': 'sha256:' + '9' * 64}, {'container_id': OLD_ID},
                       {'intent': '457'}, {'observed_at_ns': True}, {'disposition': 'updated'}):
            atomic(self.resolution_path, {**resolution, **change})
            with self.subTest(change=change), self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
                self.core.exclusive('cohort-' + 'f' * 40 + '-999')

    def test_recover_follows_recorded_direction_and_rejects_missing_or_unknown_journals(self):
        path = self.engine.path('transactions', self.key)
        with patch.object(self.engine, 'activate', return_value={'phase': 'synthetic'}) as activate:
            for direction, rollback in (('activate', False), ('rollback', True)):
                atomic(path, {**self.tx, 'direction': direction})
                self.assertEqual(self.engine.recover(self.key), {'phase': 'synthetic'})
                activate.assert_called_with(self.key, rollback=rollback)
            activate.reset_mock()
            atomic(path, {**self.tx, 'direction': 'unknown'})
            with self.assertRaisesRegex(Denied, 'x-journal-unknown'):
                self.engine.recover(self.key)
            path.unlink()
            with self.assertRaisesRegex(Denied, 'x-recover-unstarted'):
                self.engine.recover(self.key)
            activate.assert_not_called()

    def test_root_local_disposition_is_not_in_remote_command_grammar(self):
        self.assertEqual(parse(f'x-recover {SHA} {RUN}'), ('x-recover', [SHA, RUN]))
        self.assertFalse(any('reconcil' in verb for verb in GRAMMAR))
        for verb in ('x-reconcile-refresh', 'x-refresh-reconcile', 'x-session-refresh-reconcile'):
            with self.subTest(verb=verb), self.assertRaisesRegex(Denied, 'grammar'):
                parse(f'{verb} {SHA} {RUN} {self.intent}')


if __name__ == '__main__': unittest.main()
