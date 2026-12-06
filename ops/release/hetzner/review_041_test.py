"""Exact accepted runtime anchor and bounded future continuation; no live effects."""
import copy
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from contract import Denied, digest
from evidence import (PACKAGE_BUILD, REVIEW_041_BASE, REVIEW_041_HEAD, REVIEW_041_DIGEST,
                      REVIEW_041_PATHS, backend_compatibility)
from operator_github import GitHub, backend_release
from stable_current_build_test import BASE, HEAD, CurrentFixture

CONTINUED = 'f' * 40
SNAPSHOT = 'sha256:' + 'c' * 64
CI_ONLY = 'ops/release/hetzner/TEST-current-anchor.py'


class AnchorFixture:
    def __init__(self, mutate=None):
        self.rows = json.loads((Path(__file__).parent / 'fixtures/review_041_delta.json').read_text())
        package = CurrentFixture()
        old = {row['path']: row['before'] for row in self.rows if row['before'] is not None}
        anchor = {row['path']: row['after'] for row in self.rows if row['after'] is not None}
        for tree, closure in zip((old, anchor), package.trees):
            tree.update(closure)
        current = copy.deepcopy(anchor)
        current[CI_ONLY] = {'mode': '100644', 'type': 'blob', 'sha': 'd' * 40}
        self.trees = {BASE: old, HEAD: anchor, CONTINUED: current}
        if mutate:
            mutate(self.trees)
        self.gh = GitHub(object(), object())
        self.gh.tree = lambda sha: self.trees[sha]
        self.gh._read = package.gh._read

    def collect(self, head=CONTINUED):
        binding = {'sha': head, 'ci_run_id': '123', 'api_revision': BASE, 'worker_revision': BASE,
                   'non_target_snapshot_sha256': SNAPSHOT}
        class Config:
            recheck = lambda self: None
        with patch('operator_github.GitHub', return_value=self.gh), \
             patch.object(self.gh, 'main', return_value=head), \
             patch.object(self.gh, 'legacy', return_value='disabled_manually'), \
             patch.object(self.gh, 'run', return_value={'run_attempt': 1}), \
             patch.object(self.gh, 'jobs', return_value=[{'conclusion': 'success'}]):
            return backend_release(Config(), object(), binding)


class Reviewed041Tests(unittest.TestCase):
    def test_exact_182_source_rows_and_full_producer_consumer_admission_proof(self):
        fixture = AnchorFixture()
        self.assertEqual((REVIEW_041_BASE, REVIEW_041_HEAD), (BASE, HEAD))
        self.assertEqual(len(fixture.rows), 182)
        self.assertEqual(digest(fixture.rows), REVIEW_041_DIGEST)
        self.assertEqual({row['path'] for row in fixture.rows}, REVIEW_041_PATHS)
        for head in (HEAD, CONTINUED):
            value = fixture.collect(head)
            first, second = value['deltas'].values()
            self.assertEqual(first, second)
            self.assertEqual(first['reviewed_041']['review_delta_sha256'], REVIEW_041_DIGEST)
            self.assertEqual(first['reviewed_041']['continuation'], [] if head == HEAD else [CI_ONLY])
            if head == HEAD:
                self.assertEqual(first['delta_sha256'], REVIEW_041_DIGEST)
                self.assertEqual(len(first['changed_paths']), 182)
            compatibility = backend_compatibility(value, {s: BASE for s in value['deltas']}, head, SNAPSHOT)
            self.assertNotIn('exact_transition', compatibility)

    def test_anchor_bytes_delta_and_path_count_must_match(self):
        for revision in (BASE, HEAD):
            def change(trees):
                trees[revision]['libs/summary/interfaces/rest/reader-summary.controller.ts']['sha'] = 'e' * 40
            with self.subTest(revision=revision), self.assertRaisesRegex(Denied, '^operator-reviewed-delta$'):
                AnchorFixture(change).collect()
        def missing(trees):
            del trees[HEAD]['apps/x-collector/pyproject.toml']
        with self.assertRaisesRegex(Denied, '^operator-reviewed-delta$'):
            AnchorFixture(missing).collect()

    def test_runtime_hn_shared_libraries_and_build_inputs_cannot_continue(self):
        for path in ('scripts/lib/hn-archive-comment-association.ts',
                     'libs/summary/interfaces/rest/reader-summary.controller.ts',
                     'apps/x-collector/src/x_collector/scweet_adapter.py',
                     'scripts/rewrite-build-aliases.mjs', 'Dockerfile', 'tsconfig.json', 'package-lock.json'):
            def change(trees):
                trees[CONTINUED][path] = {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
            with self.subTest(path=path), self.assertRaisesRegex(Denied, '^operator-reviewed-delta$'):
                AnchorFixture(change).collect()

    def test_tampered_consumer_anchor_binding_delta_count_continuation_and_profile_refuse(self):
        value = AnchorFixture().collect()
        mutations = (
            lambda d: d['reviewed_041'].update(base=HEAD),
            lambda d: d['reviewed_041'].update(head=HEAD),
            lambda d: d['reviewed_041'].update(review_delta_sha256=SNAPSHOT),
            lambda d: d['reviewed_041'].update(delta_sha256=SNAPSHOT),
            lambda d: d['reviewed_041'].update(changed_path_count=182),
            lambda d: d['reviewed_041'].update(continuation=[CI_ONLY, CI_ONLY]),
            lambda d: d['reviewed_041'].update(continuation=['scripts/lib/hn-archive-comment-association.ts']),
            lambda d: d['changed_paths'].pop(),
            lambda d: d['changed_paths'].append('libs/summary/TEST.ts'),
            lambda d: d['package_scripts'].update(build_contract_sha256=digest(PACKAGE_BUILD)),
            lambda d: d.pop('package_scripts'),
            lambda d: d.pop('reviewed_041'),
        )
        revisions = {s: BASE for s in value['deltas']}
        for mutation in mutations:
            for service in revisions:
                candidate = copy.deepcopy(value)
                candidate['deltas'][service] = copy.deepcopy(candidate['deltas'][service])
                mutation(candidate['deltas'][service])
                with self.subTest(mutation=mutation, service=service), \
                     self.assertRaisesRegex(Denied, '^backend-sensitive-files$'):
                    backend_compatibility(candidate, revisions, CONTINUED, SNAPSHOT)

    def test_anchor_must_cover_both_targets_with_identical_proof(self):
        value = AnchorFixture().collect()
        for service in value['deltas']:
            candidate = copy.deepcopy(value)
            other = next(s for s in value['deltas'] if s != service)
            # A generic, independently admissible unchanged target is still an
            # unreviewed mixed-version cohort for this exact runtime anchor.
            candidate[('api_revision' if other == 'api' else 'worker_revision')] = CONTINUED
            candidate['deltas'][other] = {'base': CONTINUED, 'head': CONTINUED,
                'complete_delta': True, 'changed_paths': [], 'delta_sha256': digest([])}
            revisions = {s: BASE if s == service else CONTINUED for s in value['deltas']}
            with self.subTest(service=service), self.assertRaisesRegex(Denied, '^backend-sensitive-files$'):
                backend_compatibility(candidate, revisions, CONTINUED, SNAPSHOT)
        candidate = copy.deepcopy(value)
        candidate['deltas']['api'] = copy.deepcopy(candidate['deltas']['api'])
        candidate['deltas']['api']['reviewed_041']['continuation'] = []
        candidate['deltas']['api']['changed_paths'].remove(CI_ONLY)
        with self.assertRaisesRegex(Denied, '^backend-sensitive-files$'):
            backend_compatibility(candidate, {s: BASE for s in value['deltas']}, CONTINUED, SNAPSHOT)

    def test_exact_anchor_target_cannot_claim_a_different_delta_or_continuation(self):
        value = AnchorFixture().collect(HEAD)
        for changed in ('delta', 'continuation'):
            candidate = copy.deepcopy(value)
            for delta in candidate['deltas'].values():
                if changed == 'delta':
                    delta['delta_sha256'] = SNAPSHOT
                    delta['package_scripts']['delta_sha256'] = SNAPSHOT
                    delta['reviewed_041']['delta_sha256'] = SNAPSHOT
                else:
                    delta['reviewed_041']['continuation'] = ['package.json']
            with self.subTest(changed=changed), self.assertRaisesRegex(Denied, '^backend-sensitive-files$'):
                backend_compatibility(candidate, {s: BASE for s in value['deltas']}, HEAD, SNAPSHOT)


if __name__ == '__main__':
    unittest.main()
