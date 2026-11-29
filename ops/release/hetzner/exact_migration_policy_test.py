"""Exact CI/delta observations cannot authorize a different transition."""
import copy
import hashlib
import time
import unittest
from unittest.mock import patch

from contract import Denied
import exact_migration_policy as policy
from prisma_history import seal, summarize
from test_support import history_context


class Config:
    def __init__(self):
        self.checked = 0

    def recheck(self):
        self.checked += 1


class GitHub:
    def __init__(self):
        self.head = policy.TARGET
        self.legacy_state = 'disabled_manually'
        self.attempt = 1
        self.paths = ['path-' + str(index) for index in range(policy.DELTA_PATH_COUNT)]
        self.checksum = policy.DELTA
        self.job_observations = [{'name': 'example', 'conclusion': 'success'}]
        self.main_calls = 0

    def main(self):
        self.main_calls += 1
        return self.head

    def legacy(self):
        return self.legacy_state

    def run(self, run_id, sha):
        if (run_id, sha) != (policy.CI_RUN, policy.TARGET):
            raise Denied('fixture-ci')
        return {'run_attempt': self.attempt}

    def jobs(self, run):
        return self.job_observations

    def delta(self, base, target, *, allow_empty=False):
        if base == target and allow_empty:
            from contract import digest
            return [], digest([])
        assert (base, target) == (policy.BASE, policy.TARGET)
        return self.paths, self.checksum


def binding():
    return {'sha': policy.TARGET, 'ci_run_id': policy.CI_RUN,
            'api_revision': policy.BASE, 'worker_revision': policy.BASE,
            'non_target_snapshot_sha256': 'sha256:' + 'a' * 64}


class ExactObservationTests(unittest.TestCase):
    def setUp(self):
        self.config, self.github = Config(), GitHub()

    def observe(self, value=None):
        return policy.observe_delta(self.config, self.github, value or binding())

    def test_exact_input_produces_bound_observation_only(self):
        result = self.observe()
        self.assertEqual(result['delta_sha256'], policy.DELTA)
        self.assertEqual(result['changed_path_count'], 1018)
        self.assertEqual(result['non_target_snapshot_sha256'], binding()['non_target_snapshot_sha256'])
        self.assertNotIn('compatible', result)
        self.assertEqual(self.github.main_calls, 2)
        self.assertEqual(self.config.checked, 1)

    def test_changed_binding_or_snapshot_is_denied(self):
        for key, value in [('sha', 'a' * 40), ('ci_run_id', '42'),
                           ('api_revision', 'b' * 40), ('worker_revision', 'b' * 40),
                           ('non_target_snapshot_sha256', 'bad')]:
            with self.subTest(key=key), self.assertRaises(Denied):
                self.observe({**binding(), key: value})

    def test_other_delta_attempt_or_legacy_state_is_denied(self):
        for field, value in [('checksum', 'sha256:' + '0' * 64), ('paths', ['only-one']),
                             ('attempt', 2), ('legacy_state', 'active'), ('head', 'c' * 40)]:
            with self.subTest(field=field), self.assertRaises(Denied):
                prior = getattr(self.github, field)
                setattr(self.github, field, value)
                try:
                    self.observe()
                finally:
                    setattr(self.github, field, prior)

    def test_main_change_during_observation_is_denied(self):
        original = self.github.main

        def changing_main():
            return original() if self.github.main_calls == 0 else 'd' * 40

        self.github.main = changing_main
        with self.assertRaises(Denied):
            self.observe()


class ContinuationTests(unittest.TestCase):
    def test_exact_installed_runtime_and_static_blobs_only(self):
        target = 'e' * 40
        runtime = 'ops/release/hetzner/controller.py'
        static = 'ops/release/hetzner/example_test.py'
        blob = lambda raw: hashlib.sha1(b'blob ' + str(len(raw)).encode() + b'\0' + raw).hexdigest()
        runtime_sha, static_sha = blob(b'trusted'), blob(b'test')

        class ContinuationGitHub(GitHub):
            def main(self): return target
            def run(self, run_id, sha):
                assert (run_id, sha) == ('42', target)
                return {'run_attempt': 2}
            def delta(self, base, head, *, allow_empty=False):
                if (base, head) == (policy.BASE, policy.TARGET):
                    return self.paths, self.checksum
                if (base, head) == (policy.TARGET, target):
                    return [runtime, static], 'sha256:' + '2' * 64
                if (base, head) == (policy.BASE, target):
                    return self.paths + [runtime, static], 'sha256:' + '3' * 64
                raise AssertionError((base, head))
            def tree(self, sha):
                return {runtime: {'type': 'blob', 'mode': '100644', 'sha': runtime_sha},
                        static: {'type': 'blob', 'mode': '100644', 'sha': static_sha}}

        class ContinuationConfig(Config):
            def pin(self, path): self.path = path

        github, config = ContinuationGitHub(), ContinuationConfig()
        candidate = {**binding(), 'sha': target, 'ci_run_id': '42'}
        with patch.object(policy, 'CONTINUATION_RUNTIME', frozenset([runtime])), \
             patch.object(policy, 'CONTINUATION_STATIC', {static: static_sha}), \
             patch.object(policy, 'private_bytes', return_value=b'trusted'):
            observed = policy.observe_delta(config, github, candidate)
            self.assertEqual(observed['target'], target)
            self.assertEqual(observed['ci_run_attempt'], 2)
            self.assertEqual(observed['reviewed_delta_sha256'], policy.DELTA)
            with patch.object(policy, 'private_bytes', return_value=b'changed'), self.assertRaises(Denied):
                policy.observe_delta(config, github, candidate)
            with patch.object(policy, 'CONTINUATION_STATIC', {}), self.assertRaises(Denied):
                policy.observe_delta(config, github, candidate)


def inventory():
    rows = [{'name': f'202601{index:08d}_fixture', 'checksum': f'{index:064x}'}
            for index in range(112)]
    rows.append({'name': policy.MIGRATION, 'checksum': policy.MIGRATION_SHA256})
    return sorted(rows, key=lambda row: row['name'])


def item():
    return {'sha': policy.TARGET, 'ci_run_id': policy.CI_RUN,
            'archive_sha256': 'sha256:' + '1' * 64, 'image_id': 'sha256:' + '2' * 64,
            'migrations': inventory()}


def database(include_target=False):
    included = inventory() if include_target else [row for row in inventory() if row['name'] != policy.MIGRATION]
    rows = [{'id': f'{index:08x}-0000-0000-0000-000000000000',
             **row, 'started_at': '2026-01-01T00:00:00.000000Z',
             'finished_at': '2026-01-01T00:00:01.000000Z',
             'rolled_back_at': None, 'applied_steps_count': 1}
            for index, row in enumerate(included, 1)]
    proof = seal(history_context(rows), rows)
    applied, failed = summarize(proof)
    return {**{k: item()[k] for k in ('sha', 'ci_run_id', 'archive_sha256', 'image_id')},
            'version': 1, 'observed_at': int(time.time()), 'server_major': 18,
            'read_only_role': True, 'transaction_read_only': True,
            **{k: proof[k] for k in ('system_identifier', 'database', 'observer_role', 'port')},
            'history': proof, 'applied_migrations': applied, 'failed_migrations': failed}


class ExactInventoryTests(unittest.TestCase):
    def check(self, value, phase, candidate=None):
        return policy.migration_inventory(candidate or item(), value, phase, '1111111111111111111')

    def test_exact_history_before_and_after(self):
        self.assertEqual(len(self.check(database(), 'before')['applied_migrations']), 112)
        self.assertEqual(len(self.check(database(True), 'after')['applied_migrations']), 113)

    def test_missing_or_already_applied_migration_is_not_silently_accepted(self):
        with self.assertRaises(Denied):
            self.check(database(), 'after')
        with self.assertRaises(Denied):
            self.check(database(True), 'before')

    def test_candidate_and_database_binding_cannot_be_substituted(self):
        for change in ({'sha': 'a' * 40}, {'image_id': 'sha256:' + 'f' * 64},
                       {'ci_run_id': '1'}):
            with self.subTest(change=change), self.assertRaises(Denied):
                self.check(database(), 'before', {**item(), **change})
        candidate = copy.deepcopy(item())
        candidate['migrations'][-1]['checksum'] = 'f' * 64
        with self.assertRaises(Denied):
            self.check(database(), 'before', candidate)

    def test_unresolved_or_other_cluster_history_is_denied(self):
        value = database()
        value['failed_migrations'] = [value['applied_migrations'][0]]
        with self.assertRaises(Denied):
            self.check(value, 'before')
        with self.assertRaises(Denied):
            policy.migration_inventory(item(), database(), 'before', '2222222222222222222')


if __name__ == '__main__':
    unittest.main()
