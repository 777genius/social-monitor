"""New profile journaling retains schema and attempts; old journal tests stay intact."""
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from backend_controller import BackendRelease
from contract import Denied, digest
from exact_migration_journal import MigrationJournal
import exact_d5_target_policy as policy
import exact_d5_target_runtime as runtime
from exact_d5_target_policy_test import database, item, PATHS
from exact_d5_target_test_support import delta, TEST_SHA


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        for pin in (patch.object(policy, 'PATHS_SHA256', digest(PATHS)),
                    patch.object(policy, 'SOURCE_REVIEW_SHA256', 'sha256:' + 'f' * 64),
                    patch.object(runtime, 'NATIVE_PROOF_SHA256', 'sha256:' + 'a' * 64),
                    patch.object(runtime, 'TEST_SOURCE_SHA', TEST_SHA)):
            pin.start(); self.addCleanup(pin.stop)
        self.native = {'schema': 'social-monitor-d5-target-rollback-qualification-v1',
            'rollback_mode': policy.ROLLBACK_MODE, 'proof_sha256': 'sha256:' + 'a' * 64,
            'native_receipt_sha256': 'sha256:' + 'b' * 64, 'test_source_sha': TEST_SHA,
            'history_before': policy.HISTORY_BEFORE, 'history_after': policy.HISTORY_AFTER}
        self.journal = MigrationJournal(self.root / 'journal.json', item(), '1111111111111111111')

    def prepare(self):
        with patch.object(runtime, 'qualification', return_value=self.native):
            return self.journal.prepare(database(), delta(PATHS), {'qualified_backup': 'fixture'}, self.native)

    def test_separate_qualification_is_not_labelled_database_restore(self):
        record = self.prepare()
        self.assertEqual(record['schema'], 'social-monitor-d5-target-migration-intent-v1')
        self.assertNotIn('restore', record)
        self.assertEqual(self.journal.read()['rollback_qualification'], self.native)
        self.journal.mark_start_intent(database(), nonce='a' * 24, uid=40001)
        with self.assertRaises(Denied): self.journal.mark_start_intent(database(), nonce='b' * 24, uid=40002)
        self.journal.mark_migrated(database(True), runner_stopped=True, role_sessions=0)
        self.assertEqual(self.journal.read()['database_after']['history']['row_count'], 118)

    def test_historical_restore_or_changed_native_receipt_cannot_prepare(self):
        for value in ({'restore_succeeded': True}, {**self.native, 'proof_sha256': 'sha256:' + '0' * 64}):
            with patch.object(runtime, 'qualification', return_value=self.native), self.assertRaises(Denied):
                self.journal.prepare(database(), delta(PATHS), {'backup': 'fixture'}, value)
        self.assertFalse(self.journal.path.exists())

    def test_self_consistent_wrong_qualification_binding_is_rejected_on_read(self):
        self.prepare()
        record = json.loads(self.journal.path.read_text())
        record['rollback_qualification']['history_after'] = policy.HISTORY_BEFORE
        record['rollback_qualification_sha256'] = digest(record['rollback_qualification'])
        self.journal.path.write_text(json.dumps(record))
        with self.assertRaises(Denied): self.journal.read()

    def test_backend_only_lane_rejects_before_any_runtime_or_database_effect(self):
        core = SimpleNamespace(state=self.root, host=Mock())
        backend = BackendRelease(core)
        imported = backend.path('imports', policy.TARGET + '-' + policy.CI_RUN)
        imported.parent.mkdir(parents=True); imported.write_text(json.dumps(item()))
        with patch.object(backend, 'observe') as observe, self.assertRaisesRegex(Denied, 'backend-sensitive-files'):
            backend.admit(policy.TARGET + '-' + policy.CI_RUN)
        observe.assert_not_called(); core.host.assert_not_called()


if __name__ == '__main__':
    unittest.main()
