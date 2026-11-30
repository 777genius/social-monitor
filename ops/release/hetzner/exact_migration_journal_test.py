"""Offline journal checks; none authorizes a real migration."""
import json
from pathlib import Path
import tempfile
import unittest

from contract import Denied
from exact_migration_journal import MigrationJournal
from exact_migration_policy import BASE, TARGET, CI_RUN, CI_ATTEMPT, DELTA, DELTA_PATH_COUNT
from exact_migration_policy_test import database, item


def delta():
    return {'schema': 'social-monitor-exact-transition-delta-v1', 'base': BASE, 'target': TARGET,
            'ci_run_id': CI_RUN, 'ci_run_attempt': CI_ATTEMPT, 'delta_sha256': DELTA,
            'changed_path_count': DELTA_PATH_COUNT, 'reviewed_head': TARGET,
            'reviewed_delta_sha256': DELTA}


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'migration.json'
        self.journal = MigrationJournal(self.path, item(), '1111111111111111111')

    def prepare(self):
        return self.journal.prepare(database(), delta(), {'fixture_backup': True}, {'fixture_restore': True})

    def test_intent_is_one_shot_even_if_process_dies(self):
        self.prepare()
        self.journal.mark_start_intent(database(), nonce='a' * 24, uid=40001)
        with self.assertRaises(Denied):
            MigrationJournal(self.path, item(), '1111111111111111111').mark_start_intent(database(), nonce='a' * 24, uid=40001)
        self.assertEqual(self.journal.read()['phase'], 'start-intent')

    def test_success_requires_quiescence_and_full_after_inventory(self):
        self.prepare()
        self.journal.mark_start_intent(database(), nonce='a' * 24, uid=40001)
        for stopped, sessions, observed in [(False, 0, database(True)), (True, 1, database(True)),
                                            (True, False, database(True)), (True, 0, database())]:
            with self.subTest(stopped=stopped, sessions=sessions), self.assertRaises(Denied):
                self.journal.mark_migrated(observed, runner_stopped=stopped, role_sessions=sessions)
        self.assertEqual(self.journal.mark_migrated(database(True), runner_stopped=True,
                         role_sessions=0)['phase'], 'migrated')
        with self.assertRaises(Denied):
            self.journal.mark_start_intent(database(), nonce='a' * 24, uid=40001)

    def test_stale_or_wrong_prestate_and_delta_are_denied(self):
        with self.assertRaises(Denied):
            self.journal.prepare(database(True), delta(), {'backup': True}, {'restore': True})
        with self.assertRaises(Denied):
            self.journal.prepare(database(), {**delta(), 'target': '0' * 40},
                                 {'backup': True}, {'restore': True})
        self.assertFalse(self.path.exists())

    def test_corrupted_pre_and_post_evidence_is_detected(self):
        self.prepare()
        value = json.loads(self.path.read_text())
        value['backup']['fixture_backup'] = False
        self.path.write_text(json.dumps(value))
        with self.assertRaises(Denied):
            self.journal.read()
        self.path.unlink()
        self.prepare()
        self.journal.mark_start_intent(database(), nonce='a' * 24, uid=40001)
        self.journal.mark_migrated(database(True), runner_stopped=True, role_sessions=0)
        value = json.loads(self.path.read_text())
        value['database_after']['observed_at'] = 0
        self.path.write_text(json.dumps(value))
        with self.assertRaises(Denied):
            self.journal.read()

    def test_unstarted_outcome_retains_migration_and_is_idempotent(self):
        self.prepare()
        self.journal.mark_start_intent(database(), nonce='a' * 24, uid=40001)
        self.journal.mark_migrated(database(True), runner_stopped=True, role_sessions=0)
        proof = {'transaction_absent': True, 'receipts_absent': True, 'runner_absent': True,
                 'role_absent': True, 'account_absent': True, 'sessions': 0, 'processes_absent': True}
        self.assertEqual(self.journal.mark_unstarted(database(True), proof), {'phase': 'migrated-unstarted'})
        self.assertEqual(self.journal.mark_unstarted(database(True), proof), {'phase': 'migrated-unstarted'})
        self.assertEqual(self.journal.read()['phase'], 'migrated-unstarted')

    def test_cancelled_pre_effect_can_be_prepared_again_without_new_ci(self):
        self.prepare()
        self.journal.cancel()
        previous = self.journal.read()
        self.prepare()
        state = self.journal.read()
        self.assertEqual(state['phase'], 'prepared')
        from contract import digest
        self.assertEqual(state['previous_cancellations'], [{'sha256': digest(previous), 'record': previous}])


if __name__ == '__main__':
    unittest.main()
