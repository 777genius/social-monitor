"""Exact transition orchestration; not registered as a host release verb.

The existing cohort compatibility policy is evaluated before any migration
effect. A trusted adapter must also implement independent restore evidence;
without it this path intentionally cannot run. The caller holds the release
lock for the whole operation and supplies only controller-owned staged inputs.
"""
import re

from contract import DIGEST, digest, read_json, require, trusted
import cohort_compose
from exact_migration_identity import IdentityLease
from exact_migration_policy import BASE, MIGRATION_SHA256, observe_delta
from exact_migration_runner import PrismaRunner
from exact_transition_profiles import select
from worker_host import SERVICE


class ExactMigrationCoordinator:
    def __init__(self, cohort, journal, github_config, github, key, item, frontend_proof,
                 desired_sources, archive, verifier):
        self.cohort, self.core, self.journal = cohort, cohort.core, journal
        self.github_config, self.github = github_config, github
        self.key, self.item = key, item
        self.frontend_proof, self.desired_sources = frontend_proof, desired_sources
        self.archive, self.verifier = archive, verifier
        self.policy = select(item)
        require(key == item['sha'] + '-' + item['ci_run_id'] and item == journal.item,
                'exact-transition-binding')

    def observe_database(self):
        return self.core.host.evidence('database', self.core.binding(self.item))

    def preflight(self):
        cohort = self.cohort
        cohort.available()
        cohort.initialize()
        cohort.exclusive(self.key)
        snapshot, targets, values = cohort.observe(complete=True)
        for value in values.values():
            cohort.roots(value)
        revisions = {s: self.core.previous_revision(targets[s]['image']) for s in cohort_compose.BACKEND}
        require(all(value == self.policy.BASE for value in revisions.values()), 'exact-transition-binding')
        if hasattr(self.policy, 'ROLLBACK_MODE'):
            require(all(targets[s]['image'] == self.policy.OLD_IMAGE for s in cohort_compose.BACKEND),
                    'exact-transition-binding')
        env = values[SERVICE].get('Config', {}).get('Env')
        require(isinstance(env, list) and all(isinstance(entry, str) for entry in env),
                'cohort-worker-pause')
        for name, value in (('INTELLIGENCE_SUMMARY_EXECUTION_PAUSED', 'true'),
                            ('INTELLIGENCE_PERIODIC_READER_SUMMARY_SCHEDULER', 'disabled'),
                            ('INTELLIGENCE_AUTO_SUMMARY_SCHEDULER', 'disabled'),
                            ('READER_VALUE_MODE', 'jev_primary_v3')):
            require([entry for entry in env if entry.startswith(name + '=')] == [name + '=' + value],
                    'cohort-worker-pause')
        snapshot_hash = digest(snapshot)
        binding = {**self.core.binding(self.item), 'api_revision': revisions['api'],
                   'worker_revision': revisions[SERVICE], 'non_target_snapshot_sha256': snapshot_hash}
        delta = self.policy.observe_delta(self.github_config, self.github, binding)
        # This is the existing strict policy. No exact-delta observation or
        # caller-supplied flag can turn a rejection into compatibility.
        compatibility = cohort.evidence(self.item, revisions, snapshot_hash)
        cohort.exact_project_relay_absent(snapshot, compatibility)
        cohort.staged(self.item, self.frontend_proof, self.desired_sources, self.verifier, compatibility)
        cohort.archive({**self.item, 'backend_archive': str(self.archive)})
        backup = self.core.backup(self.item)
        if hasattr(self.policy, 'ROLLBACK_MODE'):
            from exact_d5_target_runtime import qualification
            restore = qualification(self.github_config)
        else:
            restore = self.historical_restore(backup)
        database = self.observe_database()
        self.journal.inventory(database, 'before')
        if hasattr(self.policy, 'ROLLBACK_MODE'):
            from exact_d5_target_publications import empty
            require(empty(self.core, absent=True)['tables'] == 0, 'database-evidence')
        return delta, backup, restore, database

    def historical_restore(self, backup):
        restore = self.core.host.evidence('migration-restore-proof', self.core.binding(self.item))
        require(restore.get('backup_id') == backup.get('backup_id')
                and restore.get('manifest_sha256') == backup.get('manifest', {}).get('sha256')
                and restore.get('system_identifier') == self.journal.system_identifier
                and restore.get('migration_sha256') == MIGRATION_SHA256
                and all(restore.get(name) is True for name in ('restore_succeeded',
                    'recovery_finished', 'prisma_migration_applied', 'legacy_sql_compatible')),
                'exact-transition-restore-proof')
        return restore

    def prepare(self):
        delta, backup, restore, database = self.preflight()
        return self.journal.prepare(database, delta, backup, restore)

    def migrate(self, nonce, uid):
        state = self.journal.read()
        require(state['phase'] == 'prepared', 'exact-transition-already-attempted')
        delta, backup, restore, database = self.preflight()
        require(digest(delta) == state['delta_sha256']
                and backup.get('backup_id') == state['backup'].get('backup_id')
                and backup.get('manifest', {}).get('sha256') == state['backup'].get('manifest', {}).get('sha256')
                and restore.get('proof_sha256') == state[
                    'rollback_qualification' if hasattr(self.policy, 'ROLLBACK_MODE') else 'restore'].get('proof_sha256')
                and isinstance(restore.get('proof_sha256'), str)
                and re.fullmatch(DIGEST, restore['proof_sha256']),
                'exact-transition-evidence-changed')
        archive = self.cohort.archive({**self.item, 'backend_archive': str(self.archive)})
        self.core.host.import_image(archive, self.item)
        lease = IdentityLease(nonce, uid)
        runner = PrismaRunner(self.item['image_id'], self.item['sha'], self.item['ci_run_id'],
                              lease.role, nonce, '/run/postgresql', uid=uid)
        runner.image_identity()
        lease.available()
        self.journal.mark_start_intent(database, nonce=nonce, uid=uid)
        try:
            lease.create()
            runner.run()
        finally:
            # Cleanup never implies the migration outcome. An exception or
            # crash leaves the durable start-intent, which forbids auto-replay.
            try:
                runner.cleanup()
            finally:
                lease.cleanup()
        sessions = lease.sessions()
        require(sessions == 0 and lease.role_state() is None and lease.account() is None
                and not lease.processes(), 'exact-transition-outcome-uncertain')
        after = self.observe_database()
        return self.journal.mark_migrated(after, runner_stopped=True, role_sessions=sessions)

    def recover(self):
        """Quiesce the exact interrupted runner; never start another attempt."""
        state = self.journal.read()
        require(state['phase'] == 'start-intent', 'exact-transition-outcome-uncertain')
        lease = IdentityLease(state['runner_nonce'], state['runner_uid'])
        runner = PrismaRunner(self.item['image_id'], self.item['sha'], self.item['ci_run_id'], lease.role,
                              state['runner_nonce'], '/run/postgresql', uid=state['runner_uid'])
        try:
            runner.cleanup()
        finally:
            lease.cleanup()
        sessions = lease.sessions()
        require(sessions == 0 and lease.role_state() is None and lease.account() is None
                and not lease.processes(), 'exact-transition-outcome-uncertain')
        # If the full after-inventory cannot be independently proven, this
        # remains start-intent and requires investigation, not an auto-retry.
        return self.journal.mark_migrated(self.observe_database(), runner_stopped=True,
                                          role_sessions=sessions)

    def activate(self):
        require(self.journal.read()['phase'] == 'migrated', 'exact-transition-outcome-uncertain')
        self.journal.inventory(self.observe_database(), 'after')
        admission_path = self.cohort.path('admissions', self.key)
        require(not admission_path.is_symlink(), 'exact-transition-binding')
        if admission_path.exists():
            admission = read_json(trusted(admission_path))
            require(all(admission.get(k) == self.item.get(k) for k in
                        ('sha', 'ci_run_id', 'archive_sha256', 'image_id')),
                    'exact-transition-binding')
        else:
            self.cohort.admit(self.key, self.item, self.frontend_proof, self.desired_sources,
                              self.archive, self.verifier)
        return self.cohort.activate(self.key)

    def rollback(self):
        # The migration is additive; retain it and use the existing cohort
        # rollback instead of restoring a stale database snapshot.
        state = self.journal.read()
        if state['phase'] == 'migrated-unstarted':
            return {'phase': 'migrated-unstarted'}
        require(state['phase'] == 'migrated', 'exact-transition-outcome-uncertain')
        after = self.observe_database()
        self.journal.inventory(after, 'after')
        tx = self.cohort.path('transactions', self.key)
        receipts = (self.cohort.path('receipts', self.key),
                    self.cohort.path('receipts', self.key + '-rollback'))
        require(not tx.is_symlink() and all(not path.is_symlink() for path in receipts),
                'exact-transition-outcome-uncertain')
        if not tx.exists() and all(not path.exists() for path in receipts):
            lease = IdentityLease(state['runner_nonce'], state['runner_uid'])
            runner = PrismaRunner(self.item['image_id'], self.item['sha'], self.item['ci_run_id'],
                                  lease.role, state['runner_nonce'], '/run/postgresql', uid=state['runner_uid'])
            require(runner.owned() is None and lease.role_state() is None and lease.account() is None
                    and lease.sessions() == 0 and not lease.processes(),
                    'exact-transition-outcome-uncertain')
            # This records only that this controller never began its cohort
            # transaction. It makes no claim that unrelated runtime is healthy.
            proof = {'transaction_absent': True, 'receipts_absent': True, 'runner_absent': True,
                     'role_absent': True, 'account_absent': True, 'sessions': 0, 'processes_absent': True}
            return self.journal.mark_unstarted(after, proof)
        return self.cohort.rollback(self.key)
