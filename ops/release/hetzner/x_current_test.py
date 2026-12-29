"""Stable live observations and root-only unknown-refresh disposition.

The controller, immutable evidence and cross-release fences are real; the host
and native ownership are explicit synthetic boundaries with no Docker daemon.
"""
import copy
from contextlib import contextmanager
import unittest
from unittest.mock import patch
from contract import Denied, read_json
import x_recovery_test
from x_test_support import OLD, OLD_ID


class XCurrent(unittest.TestCase):
    def setUp(self):
        self.fixture = x_recovery_test.XRecovery()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.engine, self.host = self.fixture.engine, self.fixture.host
        self.key = self.fixture.key

    def late_inspect_change(self, mutate):
        inspect, calls = self.host.inspect, 0

        def changed(target):
            nonlocal calls
            calls += 1
            if calls == 2:
                mutate()
            return inspect(target)

        return patch.object(self.host, 'inspect', side_effect=changed)

    def test_stable_process_and_independent_app_state_remain_verifiable(self):
        self.host.non_targets['api']['id'] = 'fixture-next-api'
        admission, tx, target, inspected = self.engine.current(self.key)
        self.assertEqual(admission, self.fixture.admission)
        self.assertEqual(tx, self.fixture.tx)
        self.assertEqual(target['id'], tx['created_id'])
        self.assertEqual(inspected['State']['StartedAt'], target['started'])

    def test_readiness_from_old_process_is_rejected_when_final_inspect_sees_restart(self):
        def restarted():
            self.host.value['State']['StartedAt'] = '2026-01-01T00:00:02Z'
            self.host.value['RestartCount'] += 1

        with self.late_inspect_change(restarted), self.assertRaisesRegex(Denied, 'x-verification-changed'):
            self.engine.current(self.key)

    def test_final_inspect_cannot_report_a_stopped_or_changed_restart_generation(self):
        original = copy.deepcopy(self.host.value)
        for change in ('stopped', 'restart-count'):
            self.host.value = copy.deepcopy(original)

            def mutate():
                if change == 'stopped':
                    self.host.value['State']['Running'] = False
                else:
                    self.host.value['RestartCount'] += 1

            with self.subTest(change=change), self.late_inspect_change(mutate), \
                    self.assertRaisesRegex(Denied, 'x-verification-changed'):
                self.engine.current(self.key)

    def test_first_snapshot_and_inspect_must_agree_before_health_probe(self):
        self.host.value['State']['StartedAt'] = '2026-01-01T00:00:02Z'
        with patch.object(self.host, 'ready') as ready, self.assertRaisesRegex(Denied, 'x-verification-changed'):
            self.engine.current(self.key)
        ready.assert_not_called()

    def test_non_target_change_during_health_probe_still_denies_verification(self):
        def changed(*args):
            self.host.non_targets['api']['id'] = 'fixture-api-changed-during-read'
            return True

        with patch.object(self.host, 'ready', side_effect=changed), \
                self.assertRaisesRegex(Denied, 'x-verification-changed'):
            self.engine.current(self.key)

    def test_ordinary_current_requires_ready_and_bypass_requires_root(self):
        self.host.ready_state = False
        with self.assertRaisesRegex(Denied, 'x-not-qualified-active'):
            self.engine.current(self.key)
        with patch('x_controller.os.geteuid', return_value=1000), \
                self.assertRaisesRegex(Denied, 'x-reconciliation-root'):
            self.engine.current(self.key, readiness=False)

    def test_unready_unknown_refresh_can_be_abandoned_without_replaying_it(self):
        original = self.fixture.unknown_refresh()
        self.host.ready_state = False
        with patch('x_controller.os.geteuid', return_value=0), \
                patch.object(self.host, 'ready', side_effect=AssertionError('quiescence is not readiness')):
            receipt = self.engine.reconcile_refresh(self.key, self.fixture.intent)
        self.assertEqual(receipt['disposition'], 'abandoned-unknown')
        self.assertEqual(self.fixture.refresh_path.read_bytes(), original)
        self.assertEqual(len(self.host.refresh_calls), 1)
        self.fixture.core.exclusive('cohort-' + 'f' * 40 + '-999')
        self.host.ready_state = True
        with self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
            self.engine.refresh(self.key, 'fixture_handle', self.fixture.intent)
        self.assertEqual(len(self.host.refresh_calls), 1)

    def test_stopped_exact_historical_owner_can_be_reconciled(self):
        original = self.fixture.unknown_refresh()
        self.host.target['running'] = self.host.value['State']['Running'] = False
        self.host.ready_state = False
        with patch('x_controller.os.geteuid', return_value=0):
            receipt = self.engine.reconcile_refresh(self.key, self.fixture.intent)
        self.assertEqual(receipt['container_id'], self.fixture.tx['created_id'])
        self.assertEqual(receipt['disposition'], 'abandoned-unknown')
        self.assertEqual(self.fixture.refresh_path.read_bytes(), original)

    def test_reconciliation_keeps_exact_active_container_and_image_binding(self):
        original = self.fixture.unknown_refresh()
        for change in ({'id': OLD_ID}, {'image': OLD}):
            before = copy.deepcopy(self.host.target)
            self.host.target.update(change)
            with self.subTest(change=change), patch('x_controller.os.geteuid', return_value=0), \
                    self.assertRaisesRegex(Denied, 'x-not-qualified-active'):
                self.engine.reconcile_refresh(self.key, self.fixture.intent)
            self.host.target = before
            self.assertFalse(self.fixture.resolution_path.exists())
            self.assertEqual(self.fixture.refresh_path.read_bytes(), original)

    def test_reconciliation_rejects_process_change_while_observing_under_ownership(self):
        original = self.fixture.unknown_refresh()
        ownership, inspect, held = self.host.ownership, self.host.inspect, False
        calls = 0

        @contextmanager
        def guarded(database=None, exclusive=False):
            nonlocal held
            self.assertTrue(exclusive)
            self.assertEqual(database, self.fixture.admission['database'])
            with ownership(database, exclusive) as share:
                held = True
                try:
                    yield share
                finally:
                    held = False

        def restarted(target):
            nonlocal calls
            self.assertTrue(held)
            calls += 1
            if calls == 2:
                self.host.value['State']['StartedAt'] = '2026-01-01T00:00:02Z'
            return inspect(target)

        with patch('x_controller.os.geteuid', return_value=0), \
                patch.object(self.host, 'ownership', guarded), patch.object(self.host, 'inspect', restarted), \
                self.assertRaisesRegex(Denied, 'x-verification-changed'):
            self.engine.reconcile_refresh(self.key, self.fixture.intent)
        self.assertEqual(calls, 2)
        self.assertFalse(self.fixture.resolution_path.exists())
        self.assertEqual(self.fixture.refresh_path.read_bytes(), original)
        self.assertEqual(read_json(self.fixture.refresh_path)['phase'], 'intent')
        with self.assertRaisesRegex(Denied, 'x-refresh-unknown'):
            self.fixture.core.exclusive('cohort-' + 'f' * 40 + '-999')


if __name__ == '__main__': unittest.main()
