"""Preparation dispositions use real journals/closure with synthetic host boundaries.

These portable tests do not qualify native root, locks, leases or Docker. The
synthetic boundary exercises controller policy without production side effects.
"""
import copy
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch
from contract import Denied, GRAMMAR, atomic, digest, parse, read_json
from x_abandonment import preparation_abandoned
from x_controller import transaction_closed
import x_recovery_test
from x_retention import ledger, retain_images, tag
from x_retention_test import Docker
from x_test_support import OLD, OLD_ID


class XAbandonment(unittest.TestCase):
    def setUp(self):
        fixture = x_recovery_test.XRecovery()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.engine, self.core, self.host = fixture.engine, fixture.core, fixture.host
        self.key, self.admission = fixture.key, fixture.admission
        self.engine.path('receipts', self.key).unlink()
        (self.engine.root / 'inbox').mkdir()
        self.host.target.update(id=OLD_ID, image=OLD)
        self.host.value['Id'] = OLD_ID
        self.host.model_matches = Mock()
        self.host.ready = Mock(side_effect=AssertionError('health must not gate preparation abandonment'))
        self.owned = False

        @contextmanager
        def ownership(database, *, exclusive):
            self.assertEqual(database, self.admission['database'])
            self.assertTrue(exclusive)
            self.host.ownership_calls.append((database, exclusive))
            if self.host.busy:
                raise Denied('fixture-ownership-busy')
            self.owned = True
            try:
                yield lambda: None
            finally:
                self.owned = False

        def restore(container, policy):
            self.assertTrue(self.owned)
            self.assertEqual(container, OLD_ID)
            self.host.value['HostConfig']['RestartPolicy'] = copy.deepcopy(policy)

        self.host.ownership = ownership
        self.host.restore_restart = Mock(side_effect=restore)
        self.tx = {'admission': self.admission, 'direction': 'activate', 'phase': 'prepared',
            'outcome': None, 'origin_id': OLD_ID, 'started_at_ns': 123456789,
            'origin_started_at': self.host.target['started'], 'origin_restart_count': 0}
        self.tx_path = self.engine.path('transactions', self.key)
        self.disposition = self.engine.path('release-reconciliations', self.key)
        atomic(self.tx_path, self.tx)
        self.docker = Docker(self.engine.root)
        self.docker.absent_images.add(self.admission['image_id'])
        self.core.host = self.docker
        self.payloads = [self.engine.path('inbox', self.key + '-' + self.admission['ci_run_attempt'], suffix)
                         for suffix in ('.zip', '.tar')]
        for path in self.payloads:
            path.write_bytes(b'synthetic candidate archive')

    def reconcile(self):
        with patch('x_abandonment.os.geteuid', return_value=0):
            return self.engine.reconcile_preparation(self.key)

    def assert_unresolved(self):
        self.assertFalse(self.disposition.exists())
        self.assertEqual(read_json(self.tx_path), self.tx)
        self.assertFalse(transaction_closed(self.tx_path))
        self.assertTrue(all(path.exists() for path in self.payloads))

    def test_stable_current_snapshot_closes_only_preparation_and_retires_unused_payload(self):
        original_journal = self.tx_path.read_bytes()
        self.host.non_targets = {'api': {'id': 'restarted-api'}, 'worker': {'id': 'fixture-worker'}}
        with self.assertRaisesRegex(Denied, 'unfinished-x-release'):
            self.core.exclusive('fixture-app-release')
        result = self.reconcile()
        self.assertEqual(result['disposition'], 'abandoned-preparation')
        self.assertEqual(result['journal_sha256'], digest(self.tx))
        self.assertEqual(result['admission_sha256'], digest(self.admission))
        self.assertEqual(result['snapshot_sha256'], digest(self.host.non_targets))
        self.assertNotEqual(result['snapshot_sha256'], self.admission['snapshot_sha256'])
        self.assertEqual(self.tx_path.read_bytes(), original_journal)
        self.assertTrue(preparation_abandoned(self.engine.root, self.key, self.admission, self.tx))
        self.assertTrue(transaction_closed(self.tx_path))
        self.assertEqual(ledger(self.engine.root), {OLD})
        self.assertEqual(self.docker.tags, {tag(OLD): OLD})
        self.assertTrue(all(not path.exists() for path in self.payloads))
        self.assertFalse(self.engine.path('receipts', self.key).exists())
        self.assertFalse(self.engine.path('receipts', self.key + '-rollback').exists())
        self.core.exclusive('fixture-app-release')
        self.assertEqual(self.reconcile(), result)
        self.assertEqual(self.tx_path.read_bytes(), original_journal)
        for rollback in (False, True):
            with self.assertRaisesRegex(Denied, 'x-release-abandoned'):
                self.engine.activate(self.key, rollback=rollback)

    def test_unready_owner_abandonment_closes_transaction_without_readiness(self):
        self.host.ready_state = False
        self.reconcile()
        self.host.ready.assert_not_called()
        self.assertTrue(transaction_closed(self.tx_path))
        self.core.exclusive('fixture-repair-release')

    def test_interrupted_restart_preparation_restores_admitted_policy(self):
        self.host.value['HostConfig']['RestartPolicy'] = {'Name': 'no', 'MaximumRetryCount': 0}
        self.reconcile()
        self.host.restore_restart.assert_called_once_with(OLD_ID, self.admission['restart_policy'])
        self.assertEqual(self.host.value['HostConfig']['RestartPolicy'], self.admission['restart_policy'])

    def test_failed_restart_readback_leaves_original_journal_unresolved(self):
        self.host.value['HostConfig']['RestartPolicy'] = {'Name': 'no', 'MaximumRetryCount': 0}
        self.host.restore_restart.side_effect = None
        with self.assertRaisesRegex(Denied, 'x-restart-changed'):
            self.reconcile()
        self.assert_unresolved()

    def test_only_original_forward_preparation_without_effect_fields_is_eligible(self):
        changes = [{'phase': phase} for phase in ('stop-intent', 'stopped', 'candidate-exited',
                   'create-intent', 'created', 'start-intent', 'finished')]
        changes += [{'direction': 'rollback'}, {'outcome': 'activated'}, {'created_id': OLD_ID},
                    {'create_at_ns': 123}, {'stop_process': {'started_at': self.tx['origin_started_at'],
                                                         'restart_count': 0}},
                    {'origin_restart_count': True}, {'origin_started_at': '0001-01-01T00:00:00Z'}]
        for fields in changes:
            with self.subTest(fields=fields):
                atomic(self.tx_path, {**self.tx, **fields})
                with self.assertRaisesRegex(Denied, 'x-preparation-not-abandonable'):
                    self.reconcile()
                self.assertFalse(self.disposition.exists())
        missing = dict(self.tx); missing.pop('origin_started_at'); atomic(self.tx_path, missing)
        with self.assertRaisesRegex(Denied, 'x-preparation-not-abandonable'):
            self.reconcile()
        self.assertEqual(self.host.ownership_calls, [])

    def test_any_prior_activation_or_rollback_receipt_refuses_abandonment(self):
        for suffix in ('', '-rollback'):
            with self.subTest(suffix=suffix):
                path = self.engine.path('receipts', self.key + suffix)
                atomic(path, {'untrusted': 'not an abandonment proof'})
                with self.assertRaisesRegex(Denied, 'x-preparation-not-abandonable'):
                    self.reconcile()
                path.unlink()
        self.assert_unresolved()

    def test_original_owner_container_image_and_process_generation_must_match(self):
        initial_target, initial_value = copy.deepcopy(self.host.target), copy.deepcopy(self.host.value)
        cases = [('target', 'id', '9' * 64), ('target', 'image', self.admission['image_id']),
                 ('target', 'running', False), ('target', 'started', '2026-02-01T00:00:01Z'),
                 ('value', 'Id', '9' * 64), ('value', 'RestartCount', 1),
                 ('value', 'RestartCount', True), ('state', 'Running', False),
                 ('state', 'StartedAt', '2026-02-01T00:00:01Z')]
        for owner, field, value in cases:
            with self.subTest(owner=owner, field=field, value=value):
                self.host.target, self.host.value = copy.deepcopy(initial_target), copy.deepcopy(initial_value)
                target = (self.host.target if owner == 'target' else self.host.value if owner == 'value'
                          else self.host.value['State'])
                target[field] = value
                with self.assertRaisesRegex(Denied, 'x-preparation-owner-changed'):
                    self.reconcile()
                self.assert_unresolved()

    def test_empty_exec_list_and_exclusive_quiescence_are_required(self):
        for execs in (['active-exec'], {}, '', False):
            with self.subTest(execs=execs):
                self.host.value['ExecIDs'] = execs
                with self.assertRaisesRegex(Denied, 'x-preparation-active-exec'):
                    self.reconcile()
        self.host.value.pop('ExecIDs')
        with self.assertRaisesRegex(Denied, 'x-preparation-active-exec'):
            self.reconcile()
        self.host.value['ExecIDs'] = None
        self.host.busy = True
        with self.assertRaisesRegex(Denied, 'fixture-ownership-busy'):
            self.reconcile()
        self.assert_unresolved()

    def test_non_target_change_during_reconciliation_keeps_fence(self):
        self.host.model_matches.side_effect = lambda *args: self.host.non_targets.update(api={'id': 'changed'})
        with self.assertRaisesRegex(Denied, 'x-preparation-snapshot-changed'):
            self.reconcile()
        self.assert_unresolved()

    def test_root_database_and_model_authority_are_required(self):
        with patch('x_abandonment.os.geteuid', return_value=1000):
            with self.assertRaisesRegex(Denied, 'x-reconciliation-root'):
                self.engine.reconcile_preparation(self.key)
        with patch.object(self.host, 'database', return_value={**self.admission['database'], 'inode': 999}):
            with self.assertRaisesRegex(Denied, 'x-runtime-changed'):
                self.reconcile()
        self.host.model_matches.side_effect = Denied('x-runtime-model')
        with self.assertRaisesRegex(Denied, 'x-runtime-model'):
            self.reconcile()
        self.assert_unresolved()

    def test_cleanup_failure_keeps_durable_disposition_and_retries_owned_candidate_retirement(self):
        self.docker.absent_images.clear()
        retain_images(self.core, self.engine.root, self.admission)
        self.docker.fail_remove_after_effect = True
        with self.assertRaisesRegex(Denied, 'host-image-remove-failed'):
            self.reconcile()
        original_disposition = self.disposition.read_bytes()
        self.assertTrue(transaction_closed(self.tx_path))
        self.assertTrue(all(path.exists() for path in self.payloads))
        self.reconcile()
        self.assertEqual(self.disposition.read_bytes(), original_disposition)
        self.assertEqual(ledger(self.engine.root), {OLD})
        self.assertTrue(all(not path.exists() for path in self.payloads))

    def test_malformed_or_mismatching_disposition_never_closes_journal(self):
        result = self.reconcile()
        for changes in ({'disposition': 'activated'}, {'journal_sha256': 'sha256:' + '0' * 64},
                        {'admission_sha256': 'sha256:' + '0' * 64}, {'container_id': '8' * 64},
                        {'origin_restart_count': True}, {'observed_at_ns': 0}, {'unexpected': True}):
            with self.subTest(changes=changes):
                atomic(self.disposition, {**result, **changes})
                self.assertFalse(transaction_closed(self.tx_path))
                with self.assertRaisesRegex(Denied, 'unfinished-x-release'):
                    self.core.exclusive('fixture-app-release')
                with self.assertRaisesRegex(Denied, 'x-reconciliation-binding'):
                    self.reconcile()
                with self.assertRaisesRegex(Denied, 'x-release-abandoned'):
                    self.engine.activate(self.key)
        atomic(self.disposition, result)
        atomic(self.tx_path, {**self.tx, 'started_at_ns': self.tx['started_at_ns'] + 1})
        self.assertFalse(transaction_closed(self.tx_path))

    def test_root_local_cli_is_not_in_ssh_grammar(self):
        self.assertFalse(any('reconcile' in verb or 'abandon' in verb for verb in GRAMMAR))
        with self.assertRaises(Denied):
            parse('x-reconcile-preparation ' + self.key)
        script = Path(__file__).with_name('x_release_reconcile.py')
        result = subprocess.run([sys.executable, '-I', str(script)], capture_output=True, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout), {'denied':
                         'x-reconciliation-binding' if os.geteuid() == 0 else 'x-reconciliation-root'})


if __name__ == '__main__':
    unittest.main()
