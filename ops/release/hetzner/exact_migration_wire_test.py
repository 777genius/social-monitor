import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from contract import Denied, parse
from exact_migration_policy import CI_RUN, TARGET
from exact_migration_wire import dispatch_migration


class WireTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.key = TARGET + '-' + CI_RUN
        directory = self.root / 'cohort/backend/imports'
        directory.mkdir(parents=True)
        self.item = {'sha': TARGET, 'ci_run_id': CI_RUN}
        (directory / (self.key + '.json')).write_text(json.dumps(self.item))
        self.core = SimpleNamespace(state=self.root, c={'backup_identity': {'system_identifier': '123'},
                                                       'evidence_max_age_seconds': 60})

    def common(self):
        return (patch('exact_migration_wire.trusted', side_effect=lambda path, **kw: Path(path)),
                patch('exact_migration_wire.sync_dir'),
                patch('exact_migration_wire.CohortRelease', return_value=Mock()),
                patch('exact_migration_wire.make_runtime_frontend_probe', return_value=Mock()),
                patch('exact_migration_wire.MigrationJournal', return_value=Mock(item=self.item)))

    def test_grammar_and_wrong_target_refused(self):
        self.assertEqual(parse('cohort-migration-run ' + TARGET + ' ' + CI_RUN),
                         ('cohort-migration-run', [TARGET, CI_RUN]))
        with self.assertRaises(Denied):
            dispatch_migration(self.core, 'migration-run', ['invalid', CI_RUN])

    def test_recovery_needs_no_frontend_staging_or_github(self):
        coordinator = Mock()
        with self.common()[0], self.common()[1], self.common()[2], self.common()[3], self.common()[4], \
             patch('exact_migration_wire.ExactMigrationCoordinator', return_value=coordinator), \
             patch('cohort_wire.staged_inputs') as staged, patch('operator_config.load') as load:
            result = dispatch_migration(self.core, 'migration-recover', [TARGET, CI_RUN])
        self.assertEqual(result, {'phase': 'migrated'})
        coordinator.recover.assert_called_once()
        staged.assert_not_called()
        load.assert_not_called()

    def test_prepare_uses_only_fixed_staged_inputs_and_github_binding(self):
        coordinator, config = Mock(), SimpleNamespace()
        staged = (self.item, {'proof': True}, {'sources': True}, Path('/fixed/archive'), 'sha256:' + 'a' * 64)
        with self.common()[0], self.common()[1], self.common()[2], self.common()[3], self.common()[4], \
             patch('exact_migration_wire.ExactMigrationCoordinator', return_value=coordinator), \
             patch('cohort_wire.staged_inputs', return_value=staged), \
             patch('operator_config.load', return_value=config), \
             patch('operator_github.GitHub', return_value=Mock()), \
             patch('operator_adapter.Runner', return_value=Mock()):
            result = dispatch_migration(self.core, 'migration-prepare', [TARGET, CI_RUN])
        self.assertEqual(result, {'phase': 'prepared'})
        self.assertEqual(config.github_binding, {'sha': TARGET, 'ci_run_id': CI_RUN})
        coordinator.prepare.assert_called_once()


if __name__ == '__main__':
    unittest.main()
