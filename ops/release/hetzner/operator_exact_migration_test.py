import unittest
from unittest.mock import Mock, patch

from contract import Denied, digest
import operator_github
from exact_migration_policy import BASE, CI_RUN, DELTA, DELTA_PATH_COUNT, TARGET


class ExactObserverTests(unittest.TestCase):
    def test_exact_review_is_produced_for_both_services_without_old_package_gate(self):
        paths = sorted(['package.json'] + ['fixture-' + str(i) for i in range(DELTA_PATH_COUNT - 1)])
        jobs = [{'id': 1, 'name': 'fixture', 'run_id': int(CI_RUN),
                 'run_attempt': 1, 'conclusion': 'success'}]
        binding = {'sha': TARGET, 'ci_run_id': CI_RUN, 'archive_sha256': 'sha256:' + '1' * 64,
                   'image_id': 'sha256:' + '2' * 64, 'api_revision': BASE, 'worker_revision': BASE,
                   'non_target_snapshot_sha256': 'sha256:' + '3' * 64}
        proof = {'schema': 'social-monitor-exact-transition-delta-v1', 'base': BASE, 'target': TARGET,
                 'ci_run_id': CI_RUN, 'ci_run_attempt': 1, 'delta_sha256': DELTA,
                 'changed_path_count': len(paths), 'reviewed_head': TARGET,
                 'reviewed_delta_sha256': DELTA, 'continuation_sha256': digest([]),
                 'jobs_sha256': digest(jobs), 'non_target_snapshot_sha256': binding['non_target_snapshot_sha256']}
        gh = Mock()
        gh.main.return_value, gh.legacy.return_value = TARGET, 'disabled_manually'
        gh.run.return_value, gh.jobs.return_value = {'run_attempt': 1}, jobs
        gh.delta.side_effect = lambda base, head, **kw: (([], digest([])) if base == head else (paths, DELTA))
        config = Mock()
        with patch.object(operator_github, 'GitHub', return_value=gh), \
             patch('exact_migration_policy.observe_delta', return_value=proof) as observe, \
             patch.object(operator_github.core_policies, 'EXACT_REVIEW_PATHS_SHA256', digest(paths)):
            result = operator_github.backend_release(config, Mock(), binding)
        observe.assert_called_once()
        gh.package_scripts.assert_not_called()
        for service in ('api', 'jev-intelligence-worker'):
            self.assertEqual(result['deltas'][service]['reviewed_exact_transition'], proof)

    def test_unrelated_continuation_keeps_existing_package_gate(self):
        target = 'c' * 40
        binding = {'sha': target, 'ci_run_id': '42', 'archive_sha256': 'sha256:' + '1' * 64,
                   'image_id': 'sha256:' + '2' * 64, 'api_revision': BASE, 'worker_revision': BASE,
                   'non_target_snapshot_sha256': 'sha256:' + '3' * 64}
        gh = Mock()
        gh.main.return_value, gh.legacy.return_value = target, 'disabled_manually'
        gh.run.return_value, gh.jobs.return_value = {'run_attempt': 1}, [{'conclusion': 'success'}]
        gh.delta.side_effect = lambda base, head, **kw: (['unrelated'], digest(['unrelated'])) if base == TARGET else (
            ['package.json'], digest(['package.json']))
        gh.package_scripts.side_effect = Denied('old-package-gate')
        with patch.object(operator_github, 'GitHub', return_value=gh), \
             patch('exact_migration_policy.observe_delta') as observe, self.assertRaises(Denied):
            operator_github.backend_release(Mock(), Mock(), binding)
        observe.assert_not_called()
        gh.package_scripts.assert_called_once()
        gh.delta.assert_called_once_with(BASE, target)


if __name__ == '__main__':
    unittest.main()
