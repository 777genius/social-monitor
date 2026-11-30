"""Explicit, fixed-argument migration commands under the existing release lock."""
import secrets

from cohort_controller import CohortRelease
import re
from contract import RUN, SHA, read_json, require, sync_dir, trusted
from exact_migration_coordinator import ExactMigrationCoordinator
from exact_migration_journal import MigrationJournal
from frontend_probe_runtime import make_runtime_frontend_probe


def dispatch_migration(core, verb, args):
    require(verb in ('migration-prepare', 'migration-run', 'migration-recover',
                     'migration-activate', 'migration-rollback', 'migration-cancel')
            and len(args) == 2 and re.fullmatch(SHA, args[0]) and re.fullmatch(RUN, args[1]),
            'exact-transition-binding')
    target, run_id = args
    key = target + '-' + run_id
    engine = CohortRelease(core, make_runtime_frontend_probe())
    root = core.state / 'cohort'
    journal_dir = root / 'migrations'
    root.mkdir(mode=0o700, exist_ok=True)
    trusted(root, directory=True)
    journal_dir.mkdir(mode=0o700, exist_ok=True)
    trusted(journal_dir, directory=True)
    sync_dir(root)
    item = read_json(trusted(root / 'backend' / 'imports' / (key + '.json')))
    require(item.get('sha') == target and item.get('ci_run_id') == run_id, 'exact-transition-binding')
    journal = MigrationJournal(journal_dir / (key + '.json'), item,
        core.c['backup_identity']['system_identifier'], core.c['evidence_max_age_seconds'])
    if verb == 'migration-cancel':
        return journal.cancel()
    if verb in ('migration-recover', 'migration-rollback'):
        coordinator = ExactMigrationCoordinator(engine, journal, None, None, key,
                                                  item, None, None, None, None)
        if verb == 'migration-recover':
            coordinator.recover()
            return {'phase': 'migrated'}
        return coordinator.rollback()
    from cohort_wire import staged_inputs
    staged_item, proof, sources, archive, verifier = staged_inputs(core, key)
    require(staged_item == item, 'exact-transition-binding')
    from operator_adapter import Runner
    from operator_config import load
    from operator_github import GitHub
    config = load()
    config.github_binding = {'sha': target, 'ci_run_id': run_id}
    coordinator = ExactMigrationCoordinator(engine, journal, config, GitHub(config, Runner()),
                                            key, item, proof, sources, archive, verifier)
    if verb == 'migration-prepare':
        coordinator.prepare()
        return {'phase': 'prepared'}
    if verb == 'migration-run':
        coordinator.migrate(secrets.token_hex(12), 20000 + secrets.randbelow(40001))
        return {'phase': 'migrated'}
    return coordinator.activate()
