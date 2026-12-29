"""Portable selected immutable Git trees/package bytes, never host or API inputs."""
import copy
import hashlib
import json
from pathlib import Path
from unittest.mock import patch

from contract import digest
from operator_github import GitHub, backend_release
import hn823_release_profile as profile

FIXTURES = Path(__file__).parent / 'fixtures'
CONTINUATION = 'a' * 40
SNAPSHOT = 'sha256:' + 'f' * 64


def blob(raw):
    return hashlib.sha1(b'blob ' + str(len(raw)).encode() + b'\0' + raw).hexdigest()


class ProfileFixture:
    def __init__(self):
        self.metadata = json.loads((FIXTURES / 'combined_831_segments.json').read_text())
        self.rows = json.loads((FIXTURES / 'combined_831_delta.json').read_text())
        base = json.loads((FIXTURES / 'combined_831_base_tree.json').read_text())
        self.trees = {profile.REFERENCE_BASE: base}
        touched = {}
        for segment in self.metadata['segments']:
            assert len(segment['rows']) == segment['count'] and digest(segment['rows']) == segment['digest']
            self.trees[segment['head']] = self.apply(self.trees[segment['base']], segment['rows'])
            for row in segment['rows']:
                touched.setdefault(row['path'], []).append(segment['name'])
        self.overlaps = {p: names for p, names in touched.items() if len(names) > 1}
        refs = self.metadata['references']
        self.trees[profile.SOURCE_HEAD] = self.apply(self.trees[refs['ops849']], self.metadata['segments'][-1]['rows'])
        assert profile.rows(base, self.trees[profile.SOURCE_HEAD]) == self.rows
        self.trees[CONTINUATION] = copy.deepcopy(self.trees[profile.SOURCE_HEAD])
        self.trees[CONTINUATION]['ops/release/hetzner/TEST-ci-only.py'] = {
            'mode': '100644', 'type': 'blob', 'sha': 'd' * 40}
        self.packages = [(FIXTURES / ('combined_831_package_' + name + '.json')).read_bytes()
                         for name in ('before', 'after')]
        self.raw = {blob(raw): raw for raw in self.packages}
        for revision, raw in zip((profile.REFERENCE_BASE, profile.SOURCE_HEAD), self.packages):
            assert self.trees[revision]['package.json']['sha'] == blob(raw)
        self.gh = GitHub(object(), object())
        self.gh.tree = lambda revision: self.trees[revision]
        self.gh._read = lambda path, _accept, _limit: self.raw[path.removeprefix('git/blobs/')]

    @staticmethod
    def apply(original, rows):
        result = copy.deepcopy(original)
        for row in rows:
            assert result.get(row['path']) == row['before']
            if row['after'] is None:
                result.pop(row['path'], None)
            else:
                result[row['path']] = row['after']
        return result

    def binding(self):
        return patch.multiple(profile, BASE=profile.REFERENCE_BASE, ANCHOR=profile.SOURCE_HEAD,
          ANCHOR_DELTA=profile.SOURCE_DELTA, ANCHOR_PATHS=frozenset(row['path'] for row in self.rows))

    def collect(self, candidate=profile.SOURCE_HEAD):
        binding = {'sha': candidate, 'ci_run_id': '123', 'api_revision': profile.REFERENCE_BASE,
          'worker_revision': profile.REFERENCE_BASE, 'non_target_snapshot_sha256': SNAPSHOT}
        class Config:
            recheck = lambda self: None
        with self.binding(), patch('operator_github.GitHub', return_value=self.gh), \
             patch.object(self.gh, 'main', return_value=candidate), \
             patch.object(self.gh, 'legacy', return_value='disabled_manually'), \
             patch.object(self.gh, 'run', return_value={'run_attempt': 1}), \
             patch.object(self.gh, 'jobs', return_value=[{'conclusion': 'success'}]):
            return backend_release(Config(), object(), binding)
