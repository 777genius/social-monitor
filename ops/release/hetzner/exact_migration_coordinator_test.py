import unittest
import json
from pathlib import Path
import tempfile
from unittest.mock import Mock, patch

from contract import Denied, digest
from exact_migration_coordinator import ExactMigrationCoordinator
from exact_migration_policy import CI_RUN, TARGET


class CoordinatorTests(unittest.TestCase):
    def setup_fixture(self):
        item = {'sha': TARGET, 'ci_run_id': CI_RUN, 'image_id': 'sha256:' + 'a' * 64}
        delta = {'reviewed_observation': True}
        backup = {'backup_id': 'synthetic', 'manifest': {'sha256': 'sha256:' + 'b' * 64}}
        restore = {'proof_sha256': 'sha256:' + 'c' * 64}
        state = {'phase': 'prepared', 'delta_sha256': digest(delta),
                 'backup': backup, 'restore': restore}
        journal = Mock(item=item)
        journal.read.side_effect = lambda: state.copy()

        def intent(database, *, nonce, uid):
            state['phase'] = 'start-intent'
        journal.mark_start_intent.side_effect = intent
        cohort = Mock()
        cohort.core = Mock()
        coordinator = ExactMigrationCoordinator(cohort, journal, Mock(), Mock(),
            TARGET + '-' + CI_RUN, item, {}, {}, '/fixture/archive', 'sha256:' + 'd' * 64)
        return coordinator, state, (delta, backup, restore, {'before': True})

    def test_start_intent_precedes_any_role_or_runner_effect(self):
        coordinator, state, observed = self.setup_fixture()
        lease = Mock(role='sm_migrate_' + '1' * 16)
        lease.sessions.return_value = 0
        lease.role_state.return_value = None
        lease.account.return_value = None
        lease.processes.return_value = []
        runner = Mock()
        lease.available.side_effect = lambda: self.assertEqual(state['phase'], 'prepared')
        lease.create.side_effect = lambda: self.assertEqual(state['phase'], 'start-intent')
        runner.run.side_effect = lambda: self.assertEqual(state['phase'], 'start-intent')
        with patch.object(coordinator, 'preflight', return_value=observed), \
             patch.object(coordinator, 'observe_database', return_value={'after': True}), \
             patch('exact_migration_coordinator.IdentityLease', return_value=lease), \
             patch('exact_migration_coordinator.PrismaRunner', return_value=runner):
            coordinator.migrate('1' * 24, 40001)
        lease.create.assert_called_once()
        coordinator.core.host.import_image.assert_called_once()
        runner.run.assert_called_once()
        runner.cleanup.assert_called_once()
        lease.cleanup.assert_called_once()
        coordinator.journal.mark_migrated.assert_called_once_with(
            {'after': True}, runner_stopped=True, role_sessions=0)

    def test_runner_failure_retains_uncertain_intent_and_cleans_identity(self):
        coordinator, state, observed = self.setup_fixture()
        lease = Mock(role='sm_migrate_' + '1' * 16)
        runner = Mock()
        runner.run.side_effect = RuntimeError('synthetic failure')
        with patch.object(coordinator, 'preflight', return_value=observed), \
             patch('exact_migration_coordinator.IdentityLease', return_value=lease), \
             patch('exact_migration_coordinator.PrismaRunner', return_value=runner), \
             self.assertRaises(RuntimeError):
            coordinator.migrate('1' * 24, 40001)
        self.assertEqual(state['phase'], 'start-intent')
        runner.cleanup.assert_called_once()
        lease.cleanup.assert_called_once()
        coordinator.journal.mark_migrated.assert_not_called()

    def test_preflight_denial_has_no_identity_or_runner_effect(self):
        coordinator, state, _ = self.setup_fixture()
        with patch.object(coordinator, 'preflight', side_effect=Denied('backend-sensitive-files')), \
             patch('exact_migration_coordinator.IdentityLease') as lease, self.assertRaises(Denied):
            coordinator.migrate('1' * 24, 40001)
        self.assertEqual(state['phase'], 'prepared')
        coordinator.journal.mark_start_intent.assert_not_called()
        lease.assert_not_called()

    def test_no_automatic_replay_after_start(self):
        coordinator, state, _ = self.setup_fixture()
        state['phase'] = 'start-intent'
        with patch.object(coordinator, 'preflight') as preflight, self.assertRaises(Denied):
            coordinator.migrate('1' * 24, 40001)
        preflight.assert_not_called()

    def test_existing_admission_resumes_without_reopening_it(self):
        coordinator, state, _ = self.setup_fixture()
        state['phase'] = 'migrated'
        with tempfile.TemporaryDirectory() as td:
            admission = Path(td) / 'admission.json'
            admission.write_text(json.dumps(coordinator.item))
            coordinator.cohort.path.return_value = admission
            with patch.object(coordinator, 'observe_database', return_value={'after': True}), \
                 patch('exact_migration_coordinator.trusted', side_effect=lambda path: path):
                coordinator.activate()
        coordinator.cohort.admit.assert_not_called()
        coordinator.cohort.activate.assert_called_once_with(TARGET + '-' + CI_RUN)

    def test_rollback_uses_existing_controller_and_retains_migration(self):
        coordinator, state, _ = self.setup_fixture()
        state['phase'] = 'migrated'
        with tempfile.TemporaryDirectory() as td:
            tx = Path(td) / 'transaction'
            tx.touch()
            coordinator.cohort.path.side_effect = lambda family, key: tx if family == 'transactions' else Path(td) / key
            with patch.object(coordinator, 'observe_database', return_value={'after': True}):
                coordinator.rollback()
        coordinator.journal.inventory.assert_called_once_with({'after': True}, 'after')
        coordinator.cohort.rollback.assert_called_once_with(TARGET + '-' + CI_RUN)

    def test_rollback_before_transaction_records_only_unstarted_outcome(self):
        coordinator, state, _ = self.setup_fixture()
        state.update({'phase': 'migrated', 'runner_nonce': '1' * 24, 'runner_uid': 40001})
        lease, runner = Mock(role='sm_migrate_' + '1' * 16), Mock()
        lease.sessions.return_value, lease.role_state.return_value = 0, None
        lease.account.return_value, lease.processes.return_value = None, []
        runner.owned.return_value = None
        with tempfile.TemporaryDirectory() as td:
            coordinator.cohort.path.side_effect = lambda family, key: Path(td) / (family + key)
            with patch.object(coordinator, 'observe_database', return_value={'after': True}), \
                 patch('exact_migration_coordinator.IdentityLease', return_value=lease), \
                 patch('exact_migration_coordinator.PrismaRunner', return_value=runner):
                coordinator.rollback()
        coordinator.journal.mark_unstarted.assert_called_once()
        coordinator.cohort.rollback.assert_not_called()

    def test_recover_quiesces_exact_identity_before_accepting_after_history(self):
        coordinator, state, _ = self.setup_fixture()
        state.update({'phase': 'start-intent', 'runner_nonce': '1' * 24, 'runner_uid': 40001})
        lease = Mock(role='sm_migrate_' + '1' * 16)
        lease.sessions.return_value = 0
        lease.role_state.return_value = None
        lease.account.return_value = None
        lease.processes.return_value = []
        runner = Mock()
        with patch.object(coordinator, 'observe_database', return_value={'after': True}), \
             patch('exact_migration_coordinator.IdentityLease', return_value=lease), \
             patch('exact_migration_coordinator.PrismaRunner', return_value=runner):
            coordinator.recover()
        runner.cleanup.assert_called_once()
        lease.cleanup.assert_called_once()
        coordinator.journal.mark_migrated.assert_called_once_with(
            {'after': True}, runner_stopped=True, role_sessions=0)


if __name__ == '__main__':
    unittest.main()
