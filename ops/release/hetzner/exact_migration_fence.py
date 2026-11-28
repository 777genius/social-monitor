"""Prevent unrelated release effects while an exact migration is unfinished."""
import re
from contract import RUN, SHA, read_json, require, trusted
from exact_migration_journal import MigrationJournal


def check(core, verb, args):
    root = core.state / 'cohort'
    directory = root / 'migrations'
    if not directory.exists() and not directory.is_symlink():
        return
    trusted(directory, directory=True)
    paths = list(directory.glob('*.json'))
    require(len(paths) <= 100, 'exact-transition-fence')
    for path in paths:
        value = read_json(trusted(path))
        item = value.get('item')
        require(isinstance(item, dict) and isinstance(item.get('sha'), str)
                and re.fullmatch(SHA, item['sha']) and isinstance(item.get('ci_run_id'), str)
                and re.fullmatch(RUN, item['ci_run_id']),
                'exact-transition-fence')
        target, run_id = item['sha'], item['ci_run_id']
        key = target + '-' + run_id
        require(path.name == key + '.json', 'exact-transition-fence')
        journal = MigrationJournal(path, item, core.c['backup_identity']['system_identifier'],
                                   core.c['evidence_max_age_seconds'])
        phase = journal.read()['phase']
        if phase in ('cancelled', 'migrated-unstarted'):
            continue
        if phase == 'migrated':
            transaction = root / 'transactions' / (key + '.json')
            if transaction.exists():
                outcome = read_json(trusted(transaction)).get('outcome')
                suffix = '-rollback' if outcome == 'rolled-back' else ''
                receipt = root / 'receipts' / (key + suffix + '.json')
                if outcome in ('activated', 'rolled-back') and receipt.is_file() and not receipt.is_symlink():
                    trusted(receipt)
                    continue
        # Observation and refreshing the exact existing GitHub auth are safe.
        if verb in ('status', 'preflight', 'cohort-verify', 'cohort-receipt'):
            continue
        if verb in ('github-auth', 'github-auth-clear') and args == [target, run_id]:
            continue
        allowed = {
            'prepared': {'cohort-migration-run', 'cohort-migration-cancel'},
            'start-intent': {'cohort-migration-recover'},
            'migrated': {'cohort-migration-activate', 'cohort-migration-rollback'},
        }
        require(args == [target, run_id] and verb in allowed.get(phase, set()),
                'exact-transition-unfinished')
