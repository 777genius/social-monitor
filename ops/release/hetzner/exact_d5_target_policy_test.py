"""Exact profile acceptance/denial with synthetic observations, no host effects."""
import copy
from pathlib import Path
import shutil
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from contract import Denied, canonical, digest
from operator_config import sha_bytes
from prisma_history import seal, summarize
from test_support import history_context
import evidence
import exact_d5_target_policy as policy
import exact_d5_target_runtime as runtime
import exact_d5_target_test_support as fixtures
import exact_migration_policy as historical
from exact_transition_profiles import select
from exact_d5_target_test_support import delta, jobs, migrations

PATHS = sorted(['prisma/migrations/fixture/migration.sql', 'libs/fixture.ts', 'package.json'] +
               ['docs/fixture-%04d.md' % i for i in range(488)])


def item():
    return {**policy.TARGET_BINDING, 'migrations': migrations()}


def database(after=False):
    included = migrations() if after else migrations()[:113]
    rows = [{'id': '%08x-0000-0000-0000-000000000000' % i, **r,
             'started_at': '2026-01-01T00:00:00.000000Z', 'finished_at': '2026-01-01T00:00:01.000000Z',
             'rolled_back_at': None, 'applied_steps_count': 1} for i, r in enumerate(included, 1)]
    rows.append({**rows[0], 'id': 'ffffffff-0000-0000-0000-000000000000', 'finished_at': None,
                 'started_at': '2025-12-31T23:59:58.000000Z',
                 'rolled_back_at': '2025-12-31T23:59:59.000000Z', 'applied_steps_count': 0})
    proof = seal(history_context(rows), rows)
    applied, failed = summarize(proof)
    return {**policy.TARGET_BINDING, 'version': 1, 'observed_at': int(time.time()), 'server_major': 18,
        'read_only_role': True, 'transaction_read_only': True,
        **{k: proof[k] for k in ('system_identifier', 'database', 'observer_role', 'port')},
        'history': proof, 'applied_migrations': applied, 'failed_migrations': failed}


class FixtureTests(unittest.TestCase):
    def test_missing_or_empty_migration_fixture_is_rejected(self):
        for exists in (False, True):
            with self.subTest(directory_exists=exists), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                if exists: (root / 'prisma/migrations').mkdir(parents=True)
                with patch.object(fixtures, '__file__', str(root / 'ops/release/hetzner/fixture.py')):
                    with self.assertRaisesRegex(AssertionError, 'requires 117 real migrations; found 0'):
                        migrations()

    def test_partial_real_source_migration_fixture_is_rejected(self):
        source = Path(__file__).resolve().parents[3] / 'prisma/migrations'
        files = sorted(p for p in source.glob('*/migration.sql') if p.parent.name <= policy.SUFFIX[-1]['name'])
        self.assertEqual(len(files), 117)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for sql in files[:-1]:
                target = root / 'prisma/migrations' / sql.parent.name / 'migration.sql'
                target.parent.mkdir(parents=True)
                shutil.copyfile(sql, target)
            with patch.object(fixtures, '__file__', str(root / 'ops/release/hetzner/fixture.py')):
                with self.assertRaisesRegex(AssertionError, 'requires 117 real migrations; found 116'):
                    migrations()

    def test_later_migrations_do_not_change_historical_target(self):
        self.assertEqual(len(migrations()), 117)
        self.assertEqual(migrations()[-4:], policy.SUFFIX)


class InventoryTests(unittest.TestCase):
    def test_actual_source_chain_and_full_attempt_history(self):
        for after, count in ((False, 113), (True, 117)):
            result = policy.migration_inventory(item(), database(after), 'after' if after else 'before',
                                                '1111111111111111111')
            self.assertEqual(len(result['applied_migrations']), count)
            self.assertEqual(result['history']['row_count'], count + 1)
            self.assertEqual(sum(r['rolled_back_at'] is not None for r in result['history']['rows']), 1)

    def test_selector_preserves_historical_policy_and_rejects_wrong_target_binding(self):
        self.assertIs(select({'sha': historical.TARGET}), historical)
        self.assertIs(select(item()), policy)
        for key in policy.TARGET_BINDING:
            with self.subTest(key=key), self.assertRaises(Denied):
                select({**item(), key: 'wrong'}) if key != 'sha' else policy.binding({**item(), key: '0' * 40})

    def test_history_chain_cannot_be_missing_modified_or_from_another_cluster(self):
        for change in ('missing', 'checksum', 'prefix'):
            value = item()
            if change == 'missing': value['migrations'].pop()
            else: value['migrations'][0 if change == 'prefix' else -1]['checksum'] = '0' * 64
            with self.subTest(change=change), self.assertRaises(Denied):
                policy.migration_inventory(value, database(), 'before', '1111111111111111111')
        with self.assertRaises(Denied):
            policy.migration_inventory(item(), database(), 'after', '1111111111111111111')
        with self.assertRaises(Denied):
            policy.migration_inventory(item(), database(True), 'after', '2222222222222222222')


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        for pin in (patch.object(policy, 'PATHS_SHA256', digest(PATHS)),
                    patch.object(policy, 'SOURCE_REVIEW_SHA256', 'sha256:' + 'f' * 64),
                    patch.object(runtime, 'NATIVE_PROOF_SHA256', 'sha256:' + 'a' * 64)):
            pin.start(); self.addCleanup(pin.stop)

    def test_finite_review_uses_its_own_fixed_path_without_changing_historical_review(self):
        import operator_config
        path = '/etc/social-monitor/release/d5-target-697b86f55-compatibility-review.json'
        raw = canonical({'version': 1, 'base': policy.BASE, 'head': policy.TARGET,
            'delta_sha256': policy.DELTA, 'paths_sha256': policy.PATHS_SHA256,
            'independent_review': True, 'all_shared_dependencies_reviewed': True, 'compatible': True})
        config = Mock()
        with patch.object(policy, 'SOURCE_REVIEW_SHA256', sha_bytes(raw)), \
             patch.object(policy, 'private_bytes', return_value=raw) as read:
            self.assertEqual(policy.source_review(config), sha_bytes(raw))
        read.assert_called_once_with(path)
        config.pin.assert_called_once_with(path, sha_bytes(raw))
        self.assertNotEqual(policy.SOURCE_REVIEW, operator_config.REVIEW)
        self.assertEqual(operator_config.REVIEW, '/etc/social-monitor/release/compatibility-review.json')

    def fixture(self):
        snapshot = 'sha256:' + 'e' * 64
        observed = delta(PATHS)
        d = {'base': policy.BASE, 'head': policy.TARGET, 'complete_delta': True,
             'changed_paths': PATHS, 'delta_sha256': policy.DELTA, 'reviewed_d5_target_transition': observed}
        return {'policy': 'backend-cohort-ci-v1', 'main_sha': policy.TARGET, 'head_sha': policy.TARGET,
            'api_revision': policy.BASE, 'worker_revision': policy.BASE, 'ci_run_id': policy.CI_RUN,
            'non_target_snapshot_sha256': snapshot, 'event': 'push', 'branch': 'main',
            'legacy_workflow': 'disabled_manually', 'jobs': ['success'] * len(jobs()),
            'job_observations': jobs(), 'run_attempt': 1,
            'deltas': {s: copy.deepcopy(d) for s in ('api', 'jev-intelligence-worker')}}

    def check(self, value):
        return evidence.backend_compatibility(value, {'api': policy.BASE, 'jev-intelligence-worker': policy.BASE},
                                               policy.TARGET, 'sha256:' + 'e' * 64)

    def test_exact_profile_is_bound_to_both_services_and_all_jobs(self):
        self.assertTrue(self.check(self.fixture())['exact_transition'])
        mutations = [lambda v: v['deltas']['api']['reviewed_d5_target_transition'].update(native_proof_sha256='sha256:'+'0'*64),
            lambda v: v['deltas']['api']['reviewed_d5_target_transition'].update(rollback_mode='database-restore'),
            lambda v: v['deltas']['api']['changed_paths'].pop(),
            lambda v: v['deltas']['jev-intelligence-worker'].pop('reviewed_d5_target_transition'),
            lambda v: v['job_observations'].pop(), lambda v: v.update(run_attempt=True)]
        for index, mutate in enumerate(mutations):
            value = self.fixture(); mutate(value)
            with self.subTest(index=index), self.assertRaises(Denied): self.check(value)

    def test_observer_rechecks_current_main_and_never_uses_historical_restore(self):
        github, config = Mock(), Mock()
        config.github_binding = {'sha': policy.TARGET, 'ci_run_id': policy.CI_RUN}
        github.main.return_value = policy.TARGET
        github.legacy.return_value = 'disabled_manually'
        github.run.return_value = {'run_attempt': 1}
        github.jobs.return_value = jobs()
        github.delta.return_value = (PATHS, policy.DELTA)
        binding = {**policy.TARGET_BINDING, 'api_revision': policy.BASE, 'worker_revision': policy.BASE,
                   'non_target_snapshot_sha256': 'sha256:' + 'e' * 64}
        with patch.object(policy, 'source_review', return_value=policy.SOURCE_REVIEW_SHA256), \
             patch.object(runtime, 'qualification', return_value={'proof_sha256': runtime.NATIVE_PROOF_SHA256}):
            self.assertEqual(policy.observe_delta(config, github, binding), delta(PATHS))
            github.main.side_effect = [policy.TARGET, '0' * 40]
            with self.assertRaises(Denied): policy.observe_delta(config, github, binding)

    def test_actual_backend_observer_wires_the_new_proof_to_both_services(self):
        import operator_github
        github, config = Mock(), Mock()
        config.github_binding = {'sha': policy.TARGET, 'ci_run_id': policy.CI_RUN}
        github.main.return_value = policy.TARGET
        github.legacy.return_value = 'disabled_manually'
        github.run.return_value = {'run_attempt': 1}
        github.jobs.return_value = jobs()
        github.delta.return_value = (PATHS, policy.DELTA)
        binding = {**policy.TARGET_BINDING, 'api_revision': policy.BASE, 'worker_revision': policy.BASE,
                   'non_target_snapshot_sha256': 'sha256:' + 'e' * 64}
        with patch.object(operator_github, 'GitHub', return_value=github), \
             patch.object(policy, 'source_review', return_value=policy.SOURCE_REVIEW_SHA256), \
             patch.object(runtime, 'qualification', return_value={'proof_sha256': runtime.NATIVE_PROOF_SHA256}):
            value = operator_github.backend_release(config, Mock(), binding)
        for service in ('api', 'jev-intelligence-worker'):
            self.assertEqual(value['deltas'][service]['reviewed_d5_target_transition'], delta(PATHS))
        github.package_scripts.assert_not_called()


if __name__ == '__main__':
    unittest.main()
