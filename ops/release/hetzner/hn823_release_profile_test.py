"""Portable actual-source composition and producer/consumer contracts; no live calls."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

from contract import Denied, digest
from evidence import PACKAGE_BUILD, PACKAGE_BUILD_CURRENT, backend_compatibility, package_ci_path, package_check_key
from hn823_profile_test_support import ProfileFixture, CONTINUATION, SNAPSHOT, blob
import hn823_release_profile as profile

HERE = Path(__file__).parent
SOURCE_BASE = profile.REFERENCE_BASE
SOURCE_HEAD = profile.SOURCE_HEAD
SYNTHETIC_CONTINUATION = CONTINUATION
DEPS = {'build_contract': PACKAGE_BUILD_CURRENT, 'is_ci_path': package_ci_path, 'is_check_key': package_check_key}
BUILD_DEPS = {key: DEPS[key] for key in ('build_contract', 'is_check_key')}

class ProfileTests(unittest.TestCase):
    def setUp(self):
        self.fixture = ProfileFixture()
        self.source_rows = self.fixture.rows
        self.trees = self.fixture.trees
        self.gh = self.fixture.gh
        self.raw = self.fixture.raw

    def reference_binding(self):
        return self.fixture.binding()

    def collect(self, candidate=SOURCE_HEAD):
        return self.fixture.collect(candidate)

    def test_unbound_profile_never_grants_authority(self):
        self.assertIsNone(profile.BASE)
        self.assertIsNone(profile.ANCHOR)
        with self.assertRaisesRegex(Denied, '^hn823-profile-unbound$'):
            profile.observe(self.gh, SOURCE_BASE, SOURCE_HEAD, profile.SOURCE_DELTA, **DEPS)

    def test_actual_combined_tree_full_producer_consumer_with_real_check_only_package_changes(self):
        qualification = profile.qualify_binding(self.gh, SOURCE_BASE, SOURCE_HEAD, self.source_rows, **DEPS)
        self.assertEqual(qualification['anchor_path_count'], 267)
        self.assertEqual(qualification['anchor_delta_sha256'], profile.SOURCE_DELTA)
        for candidate in (SOURCE_HEAD, SYNTHETIC_CONTINUATION):
            value = self.collect(candidate)
            self.assertEqual(value['deltas']['api'], value['deltas']['jev-intelligence-worker'])
            delta = value['deltas']['api']
            self.assertIn('package.json', delta['changed_paths'])
            self.assertEqual(delta['package_scripts']['changed_scripts'], ['check:collector-coordination-native', 'check:hetzner-release-tests', 'check:telegram-channel-native'])
            self.assertEqual(delta['package_scripts']['build_contract_sha256'], digest(PACKAGE_BUILD_CURRENT))
            self.assertNotEqual(delta['reviewed_hn823']['build']['before_blob'],
                             delta['reviewed_hn823']['build']['after_blob'])
            with self.reference_binding():
                compatibility = backend_compatibility(value, {s: SOURCE_BASE for s in value['deltas']}, candidate, SNAPSHOT)
            self.assertNotIn('exact_transition', compatibility)

    def test_offline_boundary_rejects_unrelated_runtime_schema_dependencies_and_authority(self):
        for path in ('libs/shared-kernel/TEST.ts', 'prisma/migrations/TEST/migration.sql',
                     'package-lock.json', 'Dockerfile', 'ops/deploy/hn-authority/TEST.py',
                     'scripts/lib/hn-archive-missing-normalizer.ts'):
            changed = copy.deepcopy(self.trees[SOURCE_HEAD])
            changed[path] = {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
            with self.subTest(path=path), self.assertRaisesRegex(Denied, '^hn823-runtime-boundary$'):
                profile.qualify_boundary(self.trees[SOURCE_BASE], changed, self.source_rows, is_ci_path=package_ci_path)

    def test_unreviewed_runtime_continuation_and_anchor_tampering_refuse(self):
        for revision, path in ((SOURCE_HEAD, 'libs/summary/interfaces/rest/hn-cohort-audit.controller.ts'),
                               (SYNTHETIC_CONTINUATION, 'libs/shared-kernel/TEST.ts'),
                               (SYNTHETIC_CONTINUATION, 'prisma/migrations/TEST/migration.sql'),
                               (SYNTHETIC_CONTINUATION, 'ops/deploy/hn-authority/TEST.py')):
            self.setUp()
            self.trees[revision][path] = {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
            with self.subTest(revision=revision, path=path), self.assertRaisesRegex(Denied, '^hn823-reviewed-delta$'):
                self.collect(SYNTHETIC_CONTINUATION)

    def test_standalone_current_build_rejects_fixed_closure_links_and_unchanged_hooks(self):
        for path, entry in (('tsconfig.json', {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}),
                            ('scripts/TEST.ts', {'mode': '120000', 'type': 'blob', 'sha': 'e' * 40}),
                            ('binding.gyp', {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40})):
            self.setUp()
            self.trees[SOURCE_HEAD][path] = entry
            with self.subTest(path=path), self.assertRaisesRegex(Denied, '^hn823-current-build$'):
                profile.current_build(self.gh, SOURCE_BASE, SOURCE_HEAD, **BUILD_DEPS)
        for field in ('postbuild', 'prepare', 'build'):
            self.setUp()
            document = json.loads(self.fixture.packages[1])
            document['scripts'][field] = 'node TEST.js'
            raw = json.dumps(document).encode()
            self.raw[blob(raw)] = raw
            for rev in (SOURCE_BASE, SOURCE_HEAD):
                self.trees[rev]['package.json']['sha'] = blob(raw)
            with self.subTest(field=field), self.assertRaisesRegex(Denied, '^hn823-current-build$'):
                profile.current_build(self.gh, SOURCE_BASE, SOURCE_HEAD, **BUILD_DEPS)

    def test_tampered_consumer_bindings_counts_profiles_and_mixed_targets_refuse(self):
        value = self.collect()
        changes = (
            lambda d: d['reviewed_hn823'].update(anchor=SOURCE_BASE),
            lambda d: d['reviewed_hn823'].update(delta_sha256=SNAPSHOT),
            lambda d: d['reviewed_hn823'].update(anchor_path_count=266),
            lambda d: d['reviewed_hn823'].update(continuation=['prisma/migrations/TEST/migration.sql']),
            lambda d: d['reviewed_hn823']['build'].update(build_contract_sha256=digest(PACKAGE_BUILD)),
            lambda d: d['reviewed_hn823']['build'].update(changed_scripts=['check:fake']),
            lambda d: d['changed_paths'].pop(),
            lambda d: d.pop('reviewed_hn823'),
        )
        for change in changes:
            candidate = copy.deepcopy(value)
            candidate['deltas']['api'] = copy.deepcopy(candidate['deltas']['api'])
            change(candidate['deltas']['api'])
            with self.subTest(change=change), self.reference_binding(), self.assertRaises(Denied):
                backend_compatibility(candidate, {s: SOURCE_BASE for s in candidate['deltas']}, SOURCE_HEAD, SNAPSHOT)
        candidate = copy.deepcopy(value)
        candidate['worker_revision'] = SOURCE_HEAD
        candidate['deltas']['jev-intelligence-worker'] = {'base': SOURCE_HEAD, 'head': SOURCE_HEAD,
            'changed_paths': [], 'complete_delta': True, 'delta_sha256': digest([])}
        with self.reference_binding(), self.assertRaisesRegex(Denied, '^backend-sensitive-files$'):
            backend_compatibility(candidate, {'api': SOURCE_BASE, 'jev-intelligence-worker': SOURCE_HEAD}, SOURCE_HEAD, SNAPSHOT)


    def test_composition_handles_actual_overlapping_rows_and_rejects_wrong_order(self):
        result = profile.composed_source_rows(self.gh)
        self.assertEqual(result, self.source_rows)
        facts = {'overlappingPaths': self.fixture.overlaps}
        self.assertEqual(len(facts['overlappingPaths']), 22)
        self.assertIn('libs/contracts/rest/openapi.snapshot.json', facts['overlappingPaths'])
        segments = profile.SOURCE_SEGMENTS
        with patch.object(profile, 'SOURCE_SEGMENTS', (segments[-1], *segments[:-1])), self.assertRaisesRegex(Denied, '^hn823-source-overlap$'):
            profile.composed_source_rows(self.gh)

    def test_exact_ops849_non_app_source_is_not_a_blanket_ci_exception(self):
        delta = next(s['rows'] for s in self.fixture.metadata['segments'] if s['name'] == 'ops849')
        non_ci = [r['path'] for r in delta if not package_ci_path(r['path'])]
        self.assertIn('ops/deploy/production-runtime/x-collector.Dockerfile', non_ci)
        self.assertIn('.github/workflows/hetzner-x-release.yml', non_ci)
        self.trees[SYNTHETIC_CONTINUATION]['ops/deploy/production-runtime/x-collector.Dockerfile'] = {
            'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
        with self.assertRaisesRegex(Denied, '^hn823-reviewed-delta$'):
            self.collect(SYNTHETIC_CONTINUATION)

    def test_combined_dispatch_precedes_legacy_calendar_continuation_trap(self):
        original = self.gh.delta
        calendar = self.fixture.metadata['references']['calendar']
        def guarded(base, head, *args, **kwargs):
            if base == calendar and head in (SOURCE_HEAD, SYNTHETIC_CONTINUATION):
                raise Denied('legacy-calendar-continuation-trap')
            return original(base, head, *args, **kwargs)
        # The old producer selected its calendar subset then entered this trap
        # before any combined fallback could run. The actual source fixture has
        # HN runtime paths which must never be classified as CI-only continuation.
        with patch.object(self.gh, 'delta', side_effect=guarded):
            value = self.collect()
        self.assertIn('reviewed_hn823', value['deltas']['api'])
        self.assertNotIn('reviewed_041', value['deltas']['api'])

    def test_public_controller_fix_can_overlap_reviewed_control_source_without_runtime_exception(self):
        changed = self.trees[SYNTHETIC_CONTINUATION]
        changed['ops/release/hetzner/evidence.py'] = {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
        qualification = profile.qualify_binding(self.gh, SOURCE_BASE, SYNTHETIC_CONTINUATION, self.source_rows, **DEPS)
        actual = profile.rows(self.trees[SOURCE_BASE], changed)
        self.assertEqual(qualification['anchor_delta_sha256'], digest(actual))
        self.assertEqual(qualification['anchor_path_count'], len(actual))
        changed['libs/summary/domain/hn-cohort-audit.ts'] = {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
        with self.assertRaisesRegex(Denied, '^hn823-runtime-boundary$'):
            profile.qualify_binding(self.gh, SOURCE_BASE, SYNTHETIC_CONTINUATION, self.source_rows, **DEPS)

    def test_exact_hn_admission_doc_continuation_producer_consumer_and_sibling_denials(self):
        document = 'ops/deploy/preliminary-web-admission/HN-AUDIT.md'
        self.trees[SYNTHETIC_CONTINUATION][document] = {
            'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
        value = self.collect(SYNTHETIC_CONTINUATION)
        for delta in value['deltas'].values():
            self.assertIn(document, delta['reviewed_hn823']['continuation'])
        with self.reference_binding():
            backend_compatibility(value, {s: SOURCE_BASE for s in value['deltas']},
                                  SYNTHETIC_CONTINUATION, SNAPSHOT)
        for path in ('ops/deploy/preliminary-web-admission/README.md',
                     'ops/deploy/preliminary-web-admission/runtime.py',
                     'ops/deploy/preliminary-web-admission/Dockerfile',
                     '.github/workflows/hetzner-x-release.yml'):
            self.setUp()
            self.assertFalse(package_ci_path(path))
            self.trees[SYNTHETIC_CONTINUATION][path] = {
                'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
            with self.subTest(path=path), self.assertRaisesRegex(Denied, '^hn823-reviewed-delta$'):
                self.collect(SYNTHETIC_CONTINUATION)
            tampered = copy.deepcopy(value)
            for delta in tampered['deltas'].values():
                delta['reviewed_hn823']['continuation'].append(path)
                delta['changed_paths'].append(path)
            with self.subTest(consumer=path), self.reference_binding(), self.assertRaises(Denied):
                backend_compatibility(tampered, {s: SOURCE_BASE for s in tampered['deltas']},
                                      SYNTHETIC_CONTINUATION, SNAPSHOT)

    def test_foreign_base_with_unchanged_foreign_runtime_cannot_be_qualified(self):
        other_base, other_anchor = 'b' * 40, 'c' * 40
        self.trees[other_base] = copy.deepcopy(self.trees[SOURCE_BASE])
        self.trees[other_anchor] = copy.deepcopy(self.trees[SOURCE_HEAD])
        foreign = {'mode': '100644', 'type': 'blob', 'sha': 'e' * 40}
        for revision in (other_base, other_anchor):
            self.trees[revision]['libs/shared-kernel/UNCHANGED-FOREIGN-RUNTIME.ts'] = foreign
        with self.assertRaisesRegex(Denied, '^hn823-anchor-binding$'):
            profile.qualify_binding(self.gh, other_base, other_anchor, self.source_rows, **DEPS)

    def test_consumer_crosslinks_actual_package_and_current_build_records(self):
        value = self.collect()
        for field, replacement in (('before_blob', 'e' * 40), ('after_blob', 'e' * 40),
                                   ('before_sha256', SNAPSHOT), ('after_sha256', SNAPSHOT)):
            changed = copy.deepcopy(value)
            for delta in changed['deltas'].values():
                delta['reviewed_hn823']['build'][field] = replacement
            self.assertEqual(changed['deltas']['api']['reviewed_hn823'],
                             changed['deltas']['jev-intelligence-worker']['reviewed_hn823'])
            with self.subTest(field=field), self.reference_binding(), self.assertRaisesRegex(Denied, '^backend-sensitive-files$'):
                backend_compatibility(changed, {s: SOURCE_BASE for s in changed['deltas']}, SOURCE_HEAD, SNAPSHOT)

    def test_profile_import_has_no_reverse_policy_dependency_and_no_bound_defaults(self):
        code = """import importlib.abc,sys
sys.path.insert(0,sys.argv[1])
class Block(importlib.abc.MetaPathFinder):
 def find_spec(self,name,path=None,target=None):
  if name in ('evidence','operator_github'):raise RuntimeError('reverse-policy-import')
sys.meta_path.insert(0,Block())
import hn823_release_profile as p
assert all(getattr(p,key) is None for key in ('BASE','ANCHOR','ANCHOR_DELTA','ANCHOR_PATHS'))
assert not {'evidence','operator_github'} & sys.modules.keys()
"""
        result = subprocess.run([sys.executable, '-I', '-B', '-c', code, str(HERE)],
                                capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr.decode())


if __name__ == '__main__':
    unittest.main()
