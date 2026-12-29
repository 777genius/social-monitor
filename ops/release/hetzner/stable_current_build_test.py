"""Reviewed 697 -> 041 package semantics; immutable synthetic API, no host effects."""
import copy
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from contract import Denied, canonical, digest
import evidence
from evidence import (PACKAGE_BUILD, REVIEW_767_DOCKERFILE,
                      REVIEW_764_DOCKERFILE, package_build_contract, package_script_proof)
from operator_github import GitHub, backend_release
from operator_github_test import blob_sha

BASE = '697b86f55a2763362ec7de9653d8e65f960461f6'
HEAD = '041c367926e2d6138d09048979c6b46a56c3077f'
FILES = {
    'Dockerfile': 'b3cce4f1cb7f131ad5bcaca06a348a206ed9e8a1',
    'tsconfig.json': '36872c4b6db19c55780a4433d4c42afc3cb29ff0',
    'tsconfig.build.json': '9ef33781c0953cd4485e380de32dec7e47dae5c8',
    'prisma.config.ts': '188ca3530882cbfaf2c6447ca9db04b1433e68c2',
    'scripts/rewrite-build-aliases.mjs': '1155417025d95054290792f498b168051ff08d3e',
    'package-lock.json': '7723e634fba3ece688502f729a21443f1fb8c0a9',
    '.dockerignore': '67d67ec4bd9efc7bc72fde60fc11a32361b591b7',
}
CHECK = 'check:telegram-channel-native'
OLD_CHECK = ("python3 -m unittest discover -s ops/deploy/telegram-channel -p 'test_*.py' && "
             'bash -n ops/deploy/telegram-channel/telegram-channel-mode.sh '
             'ops/deploy/telegram-channel/bootstrap-binding.sh && '
             'sh -n ops/deploy/telegram-channel/collection-entrypoint.sh')
NEW_CHECK = 'check:collector-coordination-native'


class CurrentFixture:
    def __init__(self, mutate=None):
        fields = json.loads((Path(__file__).parent / 'fixtures/stable_current_package_before.json').read_text())
        before, after = copy.deepcopy(fields), copy.deepcopy(fields)
        before['scripts'][CHECK] = OLD_CHECK
        after['scripts'][CHECK] = OLD_CHECK + ' && npm run ' + NEW_CHECK
        after['scripts'][NEW_CHECK] = ("python3 -B -m unittest discover -s ops/deploy/collector-coordination "
                                      "-p 'test_*.py' && bash -n ops/deploy/collector-coordination/coordinator-hook.sh")
        # Keep the actual source order so these positive immutable blobs match
        # the observed production/anchor package blobs, not just their semantics.
        ordered = {}
        for key in before['scripts']:
            ordered[key] = after['scripts'][key]
            if key == CHECK:
                ordered[NEW_CHECK] = after['scripts'][NEW_CHECK]
        after['scripts'] = ordered
        self.docs = [before, after]
        self.trees = [{p: {'mode': '100644', 'type': 'blob', 'sha': sha} for p, sha in FILES.items()}
                      for _ in range(2)]
        if mutate:
            mutate(self.trees, self.docs)
        self.raw = [(json.dumps(doc, indent=2) + '\n').encode() for doc in self.docs]
        payloads = {blob_sha(raw): raw for raw in self.raw}
        for tree, raw in zip(self.trees, self.raw):
            tree['package.json'] = {'mode': '100644', 'type': 'blob', 'sha': blob_sha(raw)}
        self.gh = GitHub(object(), object())
        self.gh.tree = lambda sha: self.trees[0 if sha == BASE else 1]
        self.gh._read = lambda path, _accept, _limit: payloads[path.removeprefix('git/blobs/')]

    def proof(self, **kwargs):
        _, delta = self.gh.delta(BASE, HEAD)
        return self.gh.package_scripts(BASE, HEAD, delta, **kwargs)


class StableCurrentBuildTests(unittest.TestCase):
    def test_reviewed_current_pair_binds_native_closure_and_check_only_changes(self):
        fixture = CurrentFixture()
        proof = fixture.proof()
        self.assertEqual(evidence.PACKAGE_BUILD_CURRENT['files'], FILES)
        self.assertEqual(proof['changed_scripts'], [NEW_CHECK, CHECK])
        self.assertEqual(proof['before_blob'], blob_sha(fixture.raw[0]))
        self.assertEqual(proof['after_blob'], blob_sha(fixture.raw[1]))
        self.assertEqual(proof['before_blob'], 'a8251f2ebe119316598389750c6d687a05aeb077')
        self.assertEqual(proof['after_blob'], '6a2cf39ec955e964f2aae9ea11fbf5a4bae259ce')
        self.assertEqual(proof['build_contract_sha256'], digest(package_build_contract(stable_current=True)))
        package_script_proof(proof, BASE, HEAD, proof['delta_sha256'])

    def test_backend_adapter_and_consumer_accept_current_profile_in_ci_only_lane(self):
        fixture = CurrentFixture()
        binding = {'sha': HEAD, 'ci_run_id': '123', 'api_revision': BASE, 'worker_revision': BASE,
                   'non_target_snapshot_sha256': 'sha256:' + 'f' * 64}
        class Config:
            recheck = lambda self: None
        with patch('operator_github.GitHub', return_value=fixture.gh), \
             patch.object(fixture.gh, 'main', return_value=HEAD), \
             patch.object(fixture.gh, 'legacy', return_value='disabled_manually'), \
             patch.object(fixture.gh, 'run', return_value={'run_attempt': 1}), \
             patch.object(fixture.gh, 'jobs', return_value=[{'conclusion': 'success'}]):
            observed = backend_release(Config(), object(), binding)
        self.assertEqual(observed['deltas']['api'], observed['deltas']['jev-intelligence-worker'])
        proof = observed['deltas']['api']['package_scripts']
        for reviewed in ({'reviewed_767': True}, {'reviewed_764': True}):
            with self.subTest(reviewed=reviewed), self.assertRaisesRegex(Denied, '^backend-sensitive-files$'):
                package_script_proof(proof, BASE, HEAD, proof['delta_sha256'], **reviewed)

    def test_each_build_file_drift_in_either_or_both_trees_refuses(self):
        for path in FILES:
            for indexes in ((0,), (1,), (0, 1)):
                def mutate(trees, docs):
                    for index in indexes:
                        trees[index][path]['sha'] = 'e' * 40
                with self.subTest(path=path, indexes=indexes), \
                     self.assertRaisesRegex(Denied, '^operator-package-build-contract$'):
                    CurrentFixture(mutate).proof()

    def test_native_command_alias_hooks_and_noncheck_fields_cannot_drift_even_together(self):
        changes = (
            lambda doc: doc['scripts'].update(build=PACKAGE_BUILD['scripts']['build']),
            lambda doc: doc['scripts'].update(build=doc['scripts']['build'] + ' && npm run ' + CHECK),
            lambda doc: doc['devDependencies'].update({'@typescript/native': 'npm:typescript@7.0.3'}),
            lambda doc: doc['devDependencies'].update({'typescript': 'npm:@typescript/typescript6@6.0.3'}),
            lambda doc: doc['scripts'].update(postbuild='npm run ' + CHECK),
            lambda doc: doc['scripts'].update(prepare='npm run ' + CHECK),
            lambda doc: doc['scripts'].update({'run:unexpected': 'changed'}),
            lambda doc: doc.update(private=False),
        )
        for change in changes:
            for indexes in ((0,), (1,), (0, 1)):
                def mutate(trees, docs):
                    for index in indexes:
                        change(docs[index])
                with self.subTest(change=change, indexes=indexes), self.assertRaises(Denied):
                    CurrentFixture(mutate).proof()

    def test_old_and_current_profiles_cannot_be_mixed_or_used_as_reviewed_transition(self):
        for docker in (PACKAGE_BUILD['files']['Dockerfile'], REVIEW_767_DOCKERFILE, REVIEW_764_DOCKERFILE):
            for index in (0, 1):
                def mutate(trees, docs):
                    trees[index]['Dockerfile']['sha'] = docker
                    trees[index]['tsconfig.json']['sha'] = PACKAGE_BUILD['files']['tsconfig.json']
                    docs[index]['scripts']['build'] = PACKAGE_BUILD['scripts']['build']
                with self.subTest(docker=docker, index=index), \
                     self.assertRaisesRegex(Denied, '^operator-package-build-contract$'):
                    CurrentFixture(mutate).proof()
        for reviewed in ({'reviewed_767': True}, {'reviewed_764': True}):
            with self.subTest(reviewed=reviewed), self.assertRaises(Denied):
                CurrentFixture().proof(**reviewed)

    def test_links_default_install_hook_and_copy_exclusion_override_refuse(self):
        for path, kind, mode in (('scripts/TEST.ts', 'blob', '120000'),
                                 ('vendor/TEST', 'commit', '160000'),
                                 ('binding.gyp', 'blob', '100644'),
                                 ('Dockerfile.dockerignore', 'blob', '100644')):
            for index in (0, 1):
                def mutate(trees, docs):
                    trees[index][path] = {'type': kind, 'mode': mode, 'sha': 'e' * 40}
                with self.subTest(path=path, index=index), \
                     self.assertRaisesRegex(Denied, '^operator-package-build-contract$'):
                    CurrentFixture(mutate).proof()


if __name__ == '__main__':
    unittest.main()
