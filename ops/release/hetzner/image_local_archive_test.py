"""Tests for the isolated historical image archive validator."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from image_local_archive import inspect_hetzner_archive
from contract import Denied
from test_support import archive, SHA, RUN

TREE = 'c' * 40
LABELS = {'org.opencontainers.image.revision': SHA, 'org.social-monitor.tree': TREE,
          'org.social-monitor.build-origin': 'hetzner-local'}


class LocalImageArchiveTest(unittest.TestCase):
    def cli(self, path, image, checksum):
        return subprocess.run([sys.executable, '-I', '-B',
            str(Path(__file__).with_name('image_local_archive.py').resolve()),
            str(path), checksum, image, SHA, TREE, '/app/prisma/migrations'],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10, check=False)

    def denied_by_api_and_cli(self, path, image, checksum):
        with self.assertRaises(Denied) as caught:
            inspect_hetzner_archive(path, checksum, image, SHA, TREE, '/app/prisma/migrations')
        self.assertIn(str(caught.exception), ('archive-path', 'archive-regular-file'))
        result = self.cli(path, image, checksum)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout), {'denied': str(caught.exception)})
        self.assertEqual(result.stderr, b'')

    def check(self, labels, sha=SHA, tree=TREE, tags=None):
        with tempfile.TemporaryDirectory(prefix='TEST-local-archive-') as tmp:
            path, image, checksum = archive(Path(tmp), tags=tags, labels=labels)
            return inspect_hetzner_archive(path, checksum, image, sha, tree, '/app/prisma/migrations')

    def test_local_provenance_and_migrations(self):
        result = self.check(dict(LABELS))
        self.assertTrue(result['migrations'])
        self.assertTrue(result['image_graph'])

    def test_direct_cli_uses_private_directory_and_cleans_layer_files(self):
        with tempfile.TemporaryDirectory(prefix='TEST-local-archive-') as tmp:
            root = Path(tmp)
            path, image, checksum = archive(root, labels=dict(LABELS))
            before = set(root.iterdir())
            result = self.cli(path, image, checksum)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(result.stdout)['migrations'])
            self.assertEqual(set(root.iterdir()), before)

    def test_both_entrypoints_refuse_non_test_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, image, checksum = archive(Path(tmp), labels=dict(LABELS))
            self.denied_by_api_and_cli(path, image, checksum)

    def test_both_entrypoints_refuse_non_private_or_writable_paths(self):
        with tempfile.TemporaryDirectory(prefix='TEST-local-archive-') as tmp:
            root = Path(tmp)
            path, image, checksum = archive(root, labels=dict(LABELS))
            root.chmod(0o755)
            self.denied_by_api_and_cli(path, image, checksum)
            root.chmod(0o700)
            path.chmod(0o666)
            self.denied_by_api_and_cli(path, image, checksum)

    def test_both_entrypoints_refuse_aliases_and_non_regular_files(self):
        with tempfile.TemporaryDirectory(prefix='TEST-local-archive-') as tmp:
            root = Path(tmp)
            actual = root / 'TEST-actual'
            actual.mkdir(mode=0o700)
            path, image, checksum = archive(actual, labels=dict(LABELS))
            linked_file = actual / 'linked.tar'
            linked_file.symlink_to(path)
            linked_parent = root / 'TEST-linked'
            linked_parent.symlink_to(actual, target_is_directory=True)
            fifo = actual / 'not-regular.tar'
            os.mkfifo(fifo)
            for invalid in (linked_file, linked_parent / path.name, fifo,
                            Path(os.path.relpath(path)), actual / '..' / actual.name / path.name):
                with self.subTest(path=str(invalid)):
                    self.denied_by_api_and_cli(invalid, image, checksum)

    def test_private_parent_must_belong_to_current_user(self):
        with tempfile.TemporaryDirectory(prefix='TEST-local-archive-') as tmp:
            path, image, checksum = archive(Path(tmp), labels=dict(LABELS))
            foreign_uid = os.geteuid() + 1
            with patch('image_local_archive.os.geteuid', return_value=foreign_uid), \
                    self.assertRaisesRegex(Denied, 'archive-path'):
                inspect_hetzner_archive(path, checksum, image, SHA, TREE, '/app/prisma/migrations')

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
