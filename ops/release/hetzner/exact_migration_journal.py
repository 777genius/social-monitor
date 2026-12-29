"""Durable, fail-closed coordination for a single Prisma migration.

The caller owns the existing controller lock, trusted state directory, archive
validation and independent observations. This module grants no SSH verb and
does not itself create containers, database roles or release admissions.
"""
from pathlib import Path
import re

from contract import atomic, digest, read_json, require
from exact_migration_policy import (BASE, TARGET, CI_RUN, CI_ATTEMPT, DELTA,
                                    DELTA_PATH_COUNT, migration_inventory)
from exact_transition_profiles import select

SCHEMA = 'social-monitor-exact-migration-intent-v1'


class MigrationJournal:
    def __init__(self, path, item, system_identifier, evidence_max_age=300):
        self.path = Path(path)
        self.item = item
        self.system_identifier = system_identifier
        self.evidence_max_age = evidence_max_age
        self.policy = select(item)
        self.retained_schema = hasattr(self.policy, 'ROLLBACK_MODE')
        self.schema = 'social-monitor-d5-target-migration-intent-v1' if self.retained_schema else SCHEMA
        self.qualification_key = 'rollback_qualification' if self.retained_schema else 'restore'

    def inventory(self, observation, phase):
        return self.policy.migration_inventory(self.item, observation, phase, self.system_identifier,
                                               self.evidence_max_age)

    def prepare(self, observation, delta, backup, restore):
        """Bind pre-state and independent evidence before any migration effect.

        The caller must obtain and validate `delta`, `backup` and `restore`
        through trusted observers. A digest binds those retained observations;
        their mere presence never independently authorizes a database write.
        """
        self.inventory(observation, 'before')
        require(all(isinstance(value, dict) and value for value in (delta, backup, restore)),
                'exact-transition-evidence-missing')
        if self.retained_schema:
            self.policy.journal_delta(delta)
            from exact_d5_target_runtime import qualification
            require(restore == qualification(), 'exact-transition-evidence-changed')
        else:
            self.historical_delta(delta)
        record = {'schema': self.schema, 'phase': 'prepared', 'item': self.item,
                  'system_identifier': self.system_identifier,
                  'database_before': observation, 'delta': delta, 'backup': backup, self.qualification_key: restore,
                  'database_before_sha256': digest(observation), 'delta_sha256': digest(delta),
                  'backup_sha256': digest(backup), self.qualification_key + '_sha256': digest(restore)}
        if self.path.exists():
            previous = self.read()
            require(previous['phase'] == 'cancelled', 'exact-transition-already-attempted')
            chain = previous.get('previous_cancellations', [])
            require(isinstance(chain, list) and len(chain) < 100, 'exact-transition-journal')
            retained = {key: value for key, value in previous.items() if key != 'previous_cancellations'}
            record['previous_cancellations'] = [*chain, {'sha256': digest(retained), 'record': retained}]
            atomic(self.path, record)
        else:
            atomic(self.path, record, immutable=True)
        return record

    def historical_delta(self, delta):
        require(all(delta.get(key) == value for key, value in {
            'schema': 'social-monitor-exact-transition-delta-v1', 'base': BASE,
            'target': self.item['sha'], 'ci_run_id': self.item['ci_run_id'],
            'reviewed_head': TARGET, 'reviewed_delta_sha256': DELTA}.items())
            and type(delta.get('ci_run_attempt')) is int and 1 <= delta['ci_run_attempt'] <= 1000
            and (self.item['sha'] != TARGET or delta['ci_run_attempt'] == CI_ATTEMPT)
            and isinstance(delta.get('delta_sha256'), str)
            and type(delta.get('changed_path_count')) is int and delta['changed_path_count'] >= DELTA_PATH_COUNT,
            'exact-transition-delta-binding')

    def read(self):
        state = read_json(self.path)
        require(isinstance(state, dict) and state.get('schema') == self.schema
                and state.get('item') == self.item and state.get('system_identifier') == self.system_identifier
                and state.get('phase') in ('prepared', 'start-intent', 'migrated',
                                           'migrated-unstarted', 'cancelled'),
                'exact-transition-journal')
        for key in ('database_before', 'delta', 'backup', self.qualification_key):
            require(isinstance(state.get(key), dict) and state[key]
                    and digest(state[key]) == state.get(key + '_sha256'), 'exact-transition-journal')
        if self.retained_schema:
            self.policy.journal_delta(state['delta'])
            from exact_d5_target_runtime import NATIVE_PROOF_SHA256, TEST_SOURCE_SHA
            saved = state['rollback_qualification']
            require(set(saved) == {'schema', 'rollback_mode', 'proof_sha256', 'native_receipt_sha256',
                                   'test_source_sha', 'history_before', 'history_after'}
                    and saved['schema'] == 'social-monitor-d5-target-rollback-qualification-v1'
                    and saved['rollback_mode'] == self.policy.ROLLBACK_MODE
                    and saved['proof_sha256'] == NATIVE_PROOF_SHA256
                    and saved['test_source_sha'] == TEST_SOURCE_SHA
                    and saved['history_before'] == self.policy.HISTORY_BEFORE
                    and saved['history_after'] == self.policy.HISTORY_AFTER
                    and re.fullmatch(r'sha256:[0-9a-f]{64}', saved['native_receipt_sha256']),
                    'exact-transition-journal')
        chain = state.get('previous_cancellations', [])
        require(isinstance(chain, list) and len(chain) <= 100
                and all(isinstance(value, dict) and set(value) == {'sha256', 'record'}
                        and isinstance(value['record'], dict) and value['record'].get('phase') == 'cancelled'
                        and digest(value['record']) == value['sha256'] for value in chain),
                'exact-transition-journal')
        if state['phase'] in ('start-intent', 'migrated', 'migrated-unstarted'):
            require(isinstance(state.get('runner_nonce'), str)
                    and re.fullmatch(r'[0-9a-f]{24}', state['runner_nonce'])
                    and type(state.get('runner_uid')) is int and 20000 <= state['runner_uid'] <= 60000,
                    'exact-transition-journal')
        if state['phase'] in ('migrated', 'migrated-unstarted'):
            require(isinstance(state.get('database_after'), dict)
                    and digest(state['database_after']) == state.get('database_after_sha256'),
                    'exact-transition-journal')
        if state['phase'] == 'migrated-unstarted':
            require(isinstance(state.get('unstarted_proof'), dict)
                    and digest(state['unstarted_proof']) == state.get('unstarted_proof_sha256'),
                    'exact-transition-journal')
        return state

    def cancel(self):
        state = self.read()
        require(state['phase'] == 'prepared', 'exact-transition-already-attempted')
        state['phase'] = 'cancelled'
        atomic(self.path, state)
        return {'phase': 'cancelled'}

    def mark_unstarted(self, observation, proof):
        state = self.read()
        if state['phase'] == 'migrated-unstarted':
            return {'phase': 'migrated-unstarted'}
        require(state['phase'] == 'migrated' and proof == {
            'transaction_absent': True, 'receipts_absent': True, 'runner_absent': True,
            'role_absent': True, 'account_absent': True, 'sessions': 0, 'processes_absent': True},
            'exact-transition-outcome-uncertain')
        self.inventory(observation, 'after')
        state['phase'] = 'migrated-unstarted'
        state['unstarted_proof'] = proof
        state['unstarted_proof_sha256'] = digest(proof)
        atomic(self.path, state)
        return {'phase': 'migrated-unstarted'}

    def mark_start_intent(self, observation, *, nonce, uid):
        """Persist intent once; a crash after this point never causes auto-replay."""
        state = self.read()
        require(state['phase'] == 'prepared', 'exact-transition-already-attempted')
        require(isinstance(nonce, str) and re.fullmatch(r'[0-9a-f]{24}', nonce)
                and type(uid) is int and 20000 <= uid <= 60000, 'exact-transition-runner-identity')
        self.inventory(observation, 'before')
        state['phase'] = 'start-intent'
        state['runner_nonce'], state['runner_uid'] = nonce, uid
        state['database_at_start_sha256'] = digest(observation)
        atomic(self.path, state)
        return state

    def mark_migrated(self, observation, *, runner_stopped, role_sessions):
        """Accept only full, independently observed Prisma history after quiescence."""
        state = self.read()
        require(state['phase'] == 'start-intent' and runner_stopped is True
                and type(role_sessions) is int and role_sessions == 0,
                'exact-transition-outcome-uncertain')
        self.inventory(observation, 'after')
        state['phase'] = 'migrated'
        state['database_after'] = observation
        state['database_after_sha256'] = digest(observation)
        atomic(self.path, state)
        return state
