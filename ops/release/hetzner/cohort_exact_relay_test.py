import unittest
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

from cohort_controller import CohortRelease
from contract import Denied
from exact_migration_journal import MigrationJournal
from exact_migration_journal_test import delta
from exact_migration_policy_test import database, item


class ExactRelayTests(unittest.TestCase):
    def test_running_relay_is_denied_for_reviewed_transition(self):
        snapshot = {'containers': {'a': {'service': 'event-relay', 'running': True}}}
        with self.assertRaises(Denied):
            CohortRelease.exact_project_relay_absent(snapshot, {'exact_transition': True})

    def test_stopped_relay_and_other_running_services_are_allowed(self):
        snapshot = {'containers': {'a': {'service': 'event-relay', 'running': False},
                                   'b': {'service': 'x-collector', 'running': True}}}
        CohortRelease.exact_project_relay_absent(snapshot, {'exact_transition': True})

    def test_unknown_relay_state_is_not_assumed_stopped(self):
        snapshot = {'containers': {'a': {'service': 'event-relay', 'running': 'false'}}}
        with self.assertRaises(Denied):
            CohortRelease.exact_project_relay_absent(snapshot, {'exact_transition': True})

    def test_ordinary_unchanged_release_policy_is_unchanged(self):
        CohortRelease.exact_project_relay_absent({'containers': {'a': {'service': 'event-relay', 'running': True}}}, {})

    def test_exact_admission_requires_matching_completed_journal(self):
        with tempfile.TemporaryDirectory() as td:
            core = SimpleNamespace(state=Path(td), c={'backup_identity': {'system_identifier': '123'},
                                                      'evidence_max_age_seconds': 60}, host=None)
            engine = CohortRelease(core)
            item = {'sha': 'a' * 40, 'ci_run_id': '123', 'image_id': 'sha256:' + 'b' * 64}
            proof = {'synthetic': 'exact'}
            compatibility = {'exact_transition': True,
                'deltas': {'api': {'reviewed_exact_transition': proof}}}
            with self.assertRaises(Denied):
                engine.exact_migration_journal(item, compatibility)
            path = engine.path('migrations', item['sha'] + '-' + item['ci_run_id'])
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({'item': item}))
            with patch('cohort_controller.trusted', side_effect=lambda value: value), \
                 patch('exact_migration_journal.MigrationJournal.read') as read:
                read.return_value = {'phase': 'migrated', 'delta': proof}
                engine.exact_migration_journal({**item, 'other_admission_field': True}, compatibility)
                for state in ({'phase': 'migrated-unstarted', 'delta': proof},
                              {'phase': 'migrated', 'delta': {'synthetic': 'other'}}):
                    read.return_value = state
                    with self.assertRaises(Denied):
                        engine.exact_migration_journal(item, compatibility)

    def test_ordinary_admission_needs_no_migration_journal(self):
        engine = CohortRelease(SimpleNamespace(state=Path('/nonexistent'), c={}, host=None))
        engine.exact_migration_journal({}, {})

    def test_real_journal_lifecycle_controls_admission(self):
        with tempfile.TemporaryDirectory() as td:
            system_id = '1111111111111111111'
            core = SimpleNamespace(state=Path(td), c={'backup_identity': {'system_identifier': system_id},
                                                      'evidence_max_age_seconds': 300}, host=None)
            engine = CohortRelease(core)
            candidate, proof = item(), delta()
            path = engine.path('migrations', candidate['sha'] + '-' + candidate['ci_run_id'])
            path.parent.mkdir(parents=True)
            journal = MigrationJournal(path, candidate, system_id)
            compatibility = {'exact_transition': True,
                'deltas': {'api': {'reviewed_exact_transition': proof}}}
            journal.prepare(database(), proof, {'backup': True}, {'restore': True})
            with patch('cohort_controller.trusted', side_effect=lambda value: value):
                with self.assertRaises(Denied):
                    engine.exact_migration_journal(candidate, compatibility)
                journal.mark_start_intent(database(), nonce='a' * 24, uid=40001)
                with self.assertRaises(Denied):
                    engine.exact_migration_journal(candidate, compatibility)
                journal.mark_migrated(database(True), runner_stopped=True, role_sessions=0)
                engine.exact_migration_journal(candidate, compatibility)
                unstarted = {'transaction_absent': True, 'receipts_absent': True, 'runner_absent': True,
                    'role_absent': True, 'account_absent': True, 'sessions': 0, 'processes_absent': True}
                journal.mark_unstarted(database(True), unstarted)
                with self.assertRaises(Denied):
                    engine.exact_migration_journal(candidate, compatibility)


if __name__ == '__main__':
    unittest.main()
