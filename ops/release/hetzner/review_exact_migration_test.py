"""The exceptional admission applies only to the observed exact transition."""
import copy
import unittest
from unittest.mock import patch

from contract import Denied, digest
import evidence as policies
import exact_migration_policy as exact

SERVICES = ('api', 'jev-intelligence-worker')
SNAPSHOT = 'sha256:' + 'a' * 64
PATHS = sorted(['Dockerfile', 'package.json', 'package-lock.json',
                'prisma/migrations/example/migration.sql', 'libs/example.ts'] +
               ['docs/fixture-%04d.md' % n for n in range(exact.DELTA_PATH_COUNT - 5)])
JOBS = [{'id': 1, 'name': 'ci', 'run_id': int(exact.CI_RUN),
         'run_attempt': exact.CI_ATTEMPT, 'conclusion': 'success'}]


def fixture():
    proof = {'schema': 'social-monitor-exact-transition-delta-v1', 'base': exact.BASE,
             'target': exact.TARGET, 'ci_run_id': exact.CI_RUN, 'ci_run_attempt': exact.CI_ATTEMPT,
             'delta_sha256': exact.DELTA, 'changed_path_count': len(PATHS),
             'reviewed_head': exact.TARGET, 'reviewed_delta_sha256': exact.DELTA,
             'continuation_sha256': digest([]), 'jobs_sha256': digest(JOBS),
             'non_target_snapshot_sha256': SNAPSHOT}
    delta = {'base': exact.BASE, 'head': exact.TARGET, 'complete_delta': True,
             'changed_paths': PATHS, 'delta_sha256': exact.DELTA,
             'reviewed_exact_transition': proof}
    return {'policy': 'backend-cohort-ci-v1', 'main_sha': exact.TARGET, 'head_sha': exact.TARGET,
            'api_revision': exact.BASE, 'worker_revision': exact.BASE,
            'ci_run_id': exact.CI_RUN, 'non_target_snapshot_sha256': SNAPSHOT,
            'event': 'push', 'branch': 'main', 'legacy_workflow': 'disabled_manually',
            'jobs': ['success'], 'job_observations': copy.deepcopy(JOBS), 'run_attempt': exact.CI_ATTEMPT,
            'deltas': {service: copy.deepcopy(delta) for service in SERVICES}}


class ExactAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.path_pin = patch.object(policies, 'EXACT_REVIEW_PATHS_SHA256', digest(PATHS))
        self.path_pin.start()
        self.addCleanup(self.path_pin.stop)
        self.revisions = {service: exact.BASE for service in SERVICES}

    def admit(self, value):
        return policies.backend_compatibility(value, self.revisions, exact.TARGET, SNAPSHOT)

    def test_exact_proof_allows_both_deltas_and_marks_receipt(self):
        result = self.admit(fixture())
        self.assertIs(result['exact_transition'], True)

    def test_proof_fields_are_bound_and_closed(self):
        changes = {'schema': 'other', 'base': '1' * 40, 'target': '2' * 40,
                   'reviewed_head': '3' * 40, 'reviewed_delta_sha256': SNAPSHOT,
                   'delta_sha256': SNAPSHOT, 'ci_run_id': '123', 'ci_run_attempt': 2,
                   'jobs_sha256': SNAPSHOT, 'non_target_snapshot_sha256': 'sha256:' + 'b' * 64,
                   'changed_path_count': len(PATHS) + 1, 'continuation_sha256': SNAPSHOT,
                   'extra': True}
        for key, changed in changes.items():
            value = fixture()
            value['deltas']['api']['reviewed_exact_transition'][key] = changed
            with self.subTest(key=key), self.assertRaises(Denied):
                self.admit(value)
        for key in fixture()['deltas']['api']['reviewed_exact_transition']:
            value = fixture()
            del value['deltas']['api']['reviewed_exact_transition'][key]
            with self.subTest(missing=key), self.assertRaises(Denied):
                self.admit(value)

    def test_observed_fields_and_paths_cannot_be_changed(self):
        mutations = [lambda v: v.update(ci_run_id='123'),
                     lambda v: v.update(run_attempt=2),
                     lambda v: v.update(jobs=['success', 'success']),
                     lambda v: v['job_observations'][0].update(id=2),
                     lambda v: v['job_observations'][0].update(run_id=123),
                     lambda v: v['job_observations'][0].update(run_attempt=2),
                     lambda v: v['deltas']['api'].update(delta_sha256=SNAPSHOT),
                     lambda v: v['deltas']['api']['changed_paths'].pop(),
                     lambda v: v['deltas']['api']['changed_paths'].append(PATHS[-1]),
                     lambda v: v['deltas']['api'].update(changed_paths=sorted(PATHS[:-1] + ['zz-unreviewed'])),
                     lambda v: v['deltas']['api'].pop('reviewed_exact_transition'),
                     lambda v: v['deltas']['api'].update(reviewed_767={}),
                     lambda v: v.update(non_target_snapshot_sha256='sha256:' + 'b' * 64)]
        for index, mutate in enumerate(mutations):
            value = fixture()
            mutate(value)
            with self.subTest(index=index), self.assertRaises(Denied):
                self.admit(value)

    def test_changed_revision_or_current_head_is_denied(self):
        value = fixture()
        self.revisions['api'] = '1' * 40
        with self.assertRaises(Denied): self.admit(value)
        self.revisions['api'] = exact.BASE
        with self.assertRaises(Denied):
            policies.backend_compatibility(value, self.revisions, '2' * 40, SNAPSHOT)

    def test_pinned_continuation_uses_current_ci_and_exact_paths(self):
        target = 'e' * 40
        continuation = {'ops/release/hetzner/runtime.py', 'ops/release/hetzner/runtime_test.py'}
        value = fixture()
        value.update(main_sha=target, head_sha=target, ci_run_id='123', run_attempt=2,
                     job_observations=[{'id': 2, 'name': 'ci', 'run_id': 123,
                                        'run_attempt': 2, 'conclusion': 'success'}])
        for delta in value['deltas'].values():
            delta.update(head=target, changed_paths=sorted(PATHS + list(continuation)),
                         delta_sha256='sha256:' + 'd' * 64)
            delta['reviewed_exact_transition'].update(target=target, ci_run_id='123', ci_run_attempt=2,
                changed_path_count=len(delta['changed_paths']), delta_sha256=delta['delta_sha256'],
                continuation_sha256='sha256:' + 'c' * 64, jobs_sha256=digest(value['job_observations']))
        with patch.object(exact, 'CONTINUATION_RUNTIME', frozenset([min(continuation)])), \
             patch.object(exact, 'CONTINUATION_STATIC', {max(continuation): '1' * 40}):
            self.assertTrue(policies.backend_compatibility(value, self.revisions, target, SNAPSHOT)['exact_transition'])
            altered = copy.deepcopy(value)
            altered['deltas']['api']['changed_paths'][-1] = 'zz-unreviewed'
            with self.assertRaises(Denied):
                policies.backend_compatibility(altered, self.revisions, target, SNAPSHOT)

    def test_regular_lane_keeps_old_receipt_shape(self):
        value = fixture()
        for delta in value['deltas'].values():
            delta.pop('reviewed_exact_transition')
            delta['changed_paths'] = ['docs/harmless.md']
        self.assertNotIn('exact_transition', self.admit(value))


if __name__ == '__main__':
    unittest.main()
