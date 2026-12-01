import copy
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from contract import Denied, digest
from evidence import (backend_compatibility, REVIEW_CAAF_BASE, REVIEW_CAAF_HEAD,
                      REVIEW_CAAF_DIGEST, REVIEW_CAAF_PATHS)
from operator_github import GitHub, backend_release


SNAPSHOT = 'sha256:' + 'c' * 64
CONTINUED = 'f' * 40


class ReviewedCaafTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.delta = json.loads((Path(__file__).parent / 'fixtures/review_caaf_delta.json').read_text())
        cls.old = {row['path']: row['before'] for row in cls.delta if row['before'] is not None}
        cls.new = {row['path']: row['after'] for row in cls.delta if row['after'] is not None}

    def collect(self, mutate=None, target=CONTINUED):
        old, reviewed = copy.deepcopy(self.old), copy.deepcopy(self.new)
        current = copy.deepcopy(reviewed)
        if target == CONTINUED:
            current['ops/release/TEST-proof.py'] = {'mode': '100644', 'type': 'blob', 'sha': 'd' * 40}
        if mutate:
            mutate(old, reviewed, current)
        trees = {REVIEW_CAAF_BASE: old, REVIEW_CAAF_HEAD: reviewed}
        if target == CONTINUED:
            trees[target] = current
        binding = {'sha': target, 'ci_run_id': '123', 'api_revision': REVIEW_CAAF_BASE,
                   'worker_revision': REVIEW_CAAF_BASE, 'non_target_snapshot_sha256': SNAPSHOT}

        class Config:
            recheck = lambda self: None

        with patch.object(GitHub, 'main', return_value=target), \
             patch.object(GitHub, 'legacy', return_value='disabled_manually'), \
             patch.object(GitHub, 'run', return_value={'run_attempt': 1}), \
             patch.object(GitHub, 'jobs', return_value=[{'conclusion': 'success'}]), \
             patch.object(GitHub, 'tree', side_effect=lambda sha: trees[sha]):
            return backend_release(Config(), object(), binding)

    def test_review_fixture_binds_every_changed_blob(self):
        self.assertEqual(digest(self.delta), REVIEW_CAAF_DIGEST)
        self.assertEqual({row['path'] for row in self.delta}, REVIEW_CAAF_PATHS)

    def test_exact_delta_and_control_only_continuation(self):
        for target in (REVIEW_CAAF_HEAD, CONTINUED):
            with self.subTest(target=target):
                proof = self.collect(target=target)['deltas']['api']['reviewed_caaf']
                self.assertEqual(proof['review_delta_sha256'], REVIEW_CAAF_DIGEST)
                self.assertEqual(proof['continuation'], [] if target == REVIEW_CAAF_HEAD
                                 else ['ops/release/TEST-proof.py'])

    def test_changed_review_or_runtime_continuation_is_refused(self):
        for mutation in (
            lambda old, reviewed, current: reviewed['Dockerfile'].update(sha='e' * 40),
            lambda old, reviewed, current: current['Dockerfile'].update(sha='e' * 40),
            lambda old, reviewed, current: current.update({'libs/TEST.ts': {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}}),
        ):
            with self.subTest(mutation=mutation), self.assertRaises(Denied):
                self.collect(mutation)

    def test_control_continuation_can_update_a_reviewed_control_path(self):
        result = self.collect(lambda old, reviewed, current:
                              current['ops/release/hetzner/evidence.py'].update(sha='e' * 40))
        self.assertIn('ops/release/hetzner/evidence.py',
                      result['deltas']['api']['reviewed_caaf']['continuation'])

    def test_forged_proof_is_refused_for_either_service(self):
        result = self.collect()
        revisions = {service: REVIEW_CAAF_BASE for service in result['deltas']}
        for service in revisions:
            for mutate in (
                lambda delta: delta['reviewed_caaf'].update(review_delta_sha256=SNAPSHOT),
                lambda delta: delta['reviewed_caaf'].update(continuation=['Dockerfile']),
                lambda delta: delta['reviewed_caaf'].update(base='a' * 40),
                lambda delta: delta['reviewed_caaf'].update(head='b' * 40),
                lambda delta: delta.pop('reviewed_caaf'),
            ):
                candidate = copy.deepcopy(result)
                mutate(candidate['deltas'][service])
                with self.subTest(service=service, mutation=mutate), self.assertRaises(Denied):
                    backend_compatibility(candidate, revisions, CONTINUED, SNAPSHOT)

    def test_stale_main_or_failed_ci_is_refused(self):
        result = self.collect()
        revisions = {service: REVIEW_CAAF_BASE for service in result['deltas']}
        for change in ({'main_sha': 'a' * 40}, {'jobs': ['success', 'failure']}):
            with self.subTest(change=change), self.assertRaises(Denied):
                backend_compatibility({**result, **change}, revisions, CONTINUED, SNAPSHOT)


if __name__ == '__main__':
    unittest.main()
