"""Portable staging checks with real synthetic ZIP/OCI bytes and no host effects."""
from pathlib import Path
import tempfile
import unittest
from contract import Denied, atomic, read_json
from controller import Controller
from x_controller import XRelease
from x_test_support import ATTEMPT, DockerModel, RUN, SHA, checksum, image_bundle


class XStaging(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='TEST-x-staging-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.docker = DockerModel(self.root, {})
        state = self.root / 'state'
        self.core = Controller({**self.docker.c, 'state': str(state), 'inbox': str(state / 'inbox'),
                                'max_archive_bytes': 10_000_000_000}, self.docker)
        self.engine = XRelease(self.core)
        # This fixture exercises receive and custody only; it never installs or
        # qualifies an operating-system root, container or live X account.
        for family in ('inbox', 'imports', 'admissions', 'transactions', 'receipts', 'refresh'):
            (state / 'x' / family).mkdir(parents=True, mode=0o700)
        self.key = SHA + '-' + RUN

    def candidate(self, attempt):
        path, image, archive_hash = image_bundle(self.root, attempt=attempt)
        self.docker.item = {'sha': SHA, 'ci_run_id': RUN, 'ci_run_attempt': attempt,
                            'archive_sha256': archive_hash, 'image_id': image,
                            'archive_bytes': path.stat().st_size}
        args = [SHA, RUN, attempt, archive_hash, image, str(path.stat().st_size)]
        return path, args

    def receive(self, path, args):
        with path.open('rb') as stream:
            return self.engine.receive(args, stream)

    def test_new_qualified_attempt_replaces_only_unadmitted_staging_selection(self):
        path, args = self.candidate(ATTEMPT)
        first = self.receive(path, args)
        first_zip = self.engine.path('inbox', self.key + '-' + ATTEMPT, '.zip')
        first_tar = self.engine.path('inbox', self.key + '-' + ATTEMPT, '.tar')
        self.assertEqual(checksum(first_zip.read_bytes()), first['archive_sha256'])
        self.assertEqual(checksum(first_tar.read_bytes()), first['tar_sha256'])

        path, args = self.candidate('3')
        latest = self.receive(path, args)
        self.assertEqual(read_json(self.engine.path('imports', self.key)), latest)
        self.assertEqual(latest['ci_run_attempt'], '3')
        self.assertNotEqual(latest['image_id'], first['image_id'])
        self.assertFalse(first_zip.exists())
        self.assertFalse(first_tar.exists())
        self.assertEqual(self.engine.archive(latest, self.key)['tar_sha256'], latest['tar_sha256'])
        self.assertFalse(self.engine.path('admissions', self.key).exists())
        self.assertEqual(self.docker.effects, [])

    def test_admission_keeps_selected_attempt_immutable_and_same_bytes_idempotent(self):
        path, args = self.candidate(ATTEMPT)
        admitted = self.receive(path, args)
        atomic(self.engine.path('admissions', self.key), admitted, immutable=True)
        self.assertEqual(self.receive(path, args), admitted)

        path, args = self.candidate('3')
        with self.assertRaisesRegex(Denied, 'x-admitted-artifact-conflict'):
            self.receive(path, args)
        self.assertEqual(read_json(self.engine.path('imports', self.key)), admitted)
        self.assertEqual(read_json(self.engine.path('admissions', self.key)), admitted)
        self.assertFalse(self.engine.path('inbox', self.key + '-3', '.zip').exists())
        self.assertFalse(self.engine.path('inbox', self.key + '-3', '.tar').exists())
        self.assertEqual(self.docker.effects, [])


if __name__ == '__main__': unittest.main()
