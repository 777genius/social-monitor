"""Tests for the isolated historical image archive validator."""
import tempfile
import unittest
from pathlib import Path

from image_local_archive import inspect_hetzner_archive
from contract import Denied
from test_support import archive, SHA, RUN

TREE = 'c' * 40
LABELS = {'org.opencontainers.image.revision': SHA, 'org.social-monitor.tree': TREE,
          'org.social-monitor.build-origin': 'hetzner-local'}


class LocalImageArchiveTest(unittest.TestCase):
    def check(self, labels, sha=SHA, tree=TREE, tags=None):
        with tempfile.TemporaryDirectory() as tmp:
            path, image, checksum = archive(Path(tmp), tags=tags, labels=labels)
            return inspect_hetzner_archive(path, checksum, image, sha, tree, '/app/prisma/migrations')

    def test_local_provenance_and_migrations(self):
        result = self.check(dict(LABELS))
        self.assertTrue(result['migrations'])
        self.assertTrue(result['image_graph'])

    def test_revision_tree_origin_and_ci_claims_fail_closed(self):
        cases = [dict(LABELS, **{'org.opencontainers.image.revision': 'd' * 40}),
                 dict(LABELS, **{'org.social-monitor.tree': 'd' * 40}),
                 dict(LABELS, **{'org.social-monitor.build-origin': 'github'}),
                 dict(LABELS, **{'social-monitor.ci-run-id': RUN})]
        for labels in cases:
            with self.subTest(labels=labels), self.assertRaisesRegex(Denied, 'image-labels'):
                self.check(labels)
        with self.assertRaisesRegex(Denied, 'image-labels'):
            self.check(dict(LABELS), tree='bad')

    def test_tagged_archive_is_rejected(self):
        with self.assertRaisesRegex(Denied, 'archive-tags-forbidden'):
            self.check(dict(LABELS), tags=['untrusted:latest'])


if __name__ == '__main__':
    unittest.main()
