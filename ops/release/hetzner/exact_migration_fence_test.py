import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from contract import Denied
from exact_migration_fence import check
from exact_migration_policy import CI_RUN, TARGET


class FenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.folder = self.root / 'cohort' / 'migrations'
        self.folder.mkdir(parents=True)
        self.key = TARGET + '-' + CI_RUN
        (self.folder / (self.key + '.json')).write_text(json.dumps(
            {'item': {'sha': TARGET, 'ci_run_id': CI_RUN}}))
        self.core = SimpleNamespace(state=self.root, c={'backup_identity': {'system_identifier': '123'},
                                                       'evidence_max_age_seconds': 60})
        self.patches = [patch('exact_migration_fence.trusted', side_effect=lambda path, **kw: Path(path)),
                        patch('exact_migration_fence.MigrationJournal')]
        self.trusted, self.journal = [p.start() for p in self.patches]
        self.addCleanup(lambda: [p.stop() for p in reversed(self.patches)])

    def phase(self, value):
        self.journal.return_value.read.return_value = {'phase': value}

    def test_prepared_allows_only_same_run_or_cancel(self):
        self.phase('prepared')
        for verb in ('cohort-migration-run', 'cohort-migration-cancel', 'github-auth'):
            check(self.core, verb, [TARGET, CI_RUN])
        with self.assertRaises(Denied):
            check(self.core, 'cohort-activate', [TARGET, CI_RUN])
        with self.assertRaises(Denied):
            check(self.core, 'cohort-migration-run', ['a' * 40, '1'])

    def test_uncertain_attempt_only_allows_recovery(self):
        self.phase('start-intent')
        check(self.core, 'cohort-migration-recover', [TARGET, CI_RUN])
        check(self.core, 'status', [])
        for verb in ('cohort-migration-run', 'cohort-migration-cancel', 'cohort-activate'):
            with self.subTest(verb=verb), self.assertRaises(Denied):
                check(self.core, verb, [TARGET, CI_RUN])

    def test_migrated_unblocks_other_releases_only_after_terminal_receipt(self):
        self.phase('migrated')
        check(self.core, 'cohort-migration-activate', [TARGET, CI_RUN])
        with self.assertRaises(Denied):
            check(self.core, 'cohort-activate', ['a' * 40, '1'])
        tx = self.root / 'cohort' / 'transactions'
        tx.mkdir()
        (tx / (self.key + '.json')).write_text('{"outcome":"activated"}')
        with self.assertRaises(Denied):
            check(self.core, 'cohort-activate', ['a' * 40, '1'])
        receipts = self.root / 'cohort' / 'receipts'
        receipts.mkdir()
        (receipts / (self.key + '.json')).write_text('{}')
        check(self.core, 'cohort-activate', ['a' * 40, '1'])

    def test_cancelled_does_not_fence_future_release(self):
        for phase in ('cancelled', 'migrated-unstarted'):
            self.phase(phase)
            check(self.core, 'cohort-activate', ['a' * 40, '1'])


if __name__ == '__main__':
    unittest.main()
