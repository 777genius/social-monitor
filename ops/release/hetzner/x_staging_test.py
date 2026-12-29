"""Portable staging checks with real synthetic ZIP/OCI bytes and no host effects."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from contract import Denied, atomic, digest, read_json
from controller import Controller
from x_controller import XRelease, historical_admission, transaction_closed
from x_retention import finish_retention, retain_images
from x_test_support import ATTEMPT, DockerModel, NEW_ID, OLD, OLD_ID, RUN, SHA, checksum, image_bundle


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

    def admitted_candidate(self, outcome=None):
        path, args = self.candidate(ATTEMPT)
        item = self.receive(path, args)
        admission = {**item, 'previous_image_id': OLD, 'previous_container_id': OLD_ID,
            'database': {'relative': 'state.db', 'device': 1, 'inode': 2},
            'runtime_sha256': 'sha256:' + 'e' * 64, 'snapshot_sha256': 'sha256:' + 'f' * 64}
        atomic(self.engine.path('admissions', self.key), admission, immutable=True)
        tx = {'admission': admission, 'phase': 'finished' if outcome else 'prepared',
              'direction': 'rollback' if outcome == 'rolled-back' else 'activate',
              'outcome': outcome, 'origin_id': OLD_ID, 'created_id': NEW_ID, 'started_at_ns': 123456789}
        atomic(self.engine.path('transactions', self.key), tx)
        if outcome:
            receipt = {**admission, 'schema': 'social-monitor-x-release-receipt-v1',
                'admission_sha256': digest(admission), 'scope': ['social-x-collector'],
                'container_id': NEW_ID, 'outcome': outcome, 'started_at_ns': tx['started_at_ns'],
                'active_image_id': OLD if outcome == 'rolled-back' else admission['image_id']}
            suffix = '-rollback' if outcome == 'rolled-back' else ''
            atomic(self.engine.path('receipts', self.key + suffix), receipt, immutable=True)
            retain_images(self.core, self.engine.root, admission)
            finish_retention(self.core, self.engine.root, self.key, admission,
                             historical_admission=historical_admission, transaction_closed=transaction_closed)
        return item, admission

    def assert_completed_read(self, outcome):
        _, admission = self.admitted_candidate(outcome)
        for suffix in ('.zip', '.tar'):
            self.assertFalse(self.engine.path('inbox', self.key + '-' + ATTEMPT, suffix).exists())
        tx_path = self.engine.path('transactions', self.key)
        before, effects = tx_path.read_bytes(), list(self.docker.effects)
        with patch.object(self.docker, 'evidence', side_effect=AssertionError('historical read must not renew authority')):
            self.assertEqual(self.engine.admit(self.key), admission)
        self.assertEqual(tx_path.read_bytes(), before)
        self.assertEqual(self.docker.effects, effects)

    def test_completed_activation_admission_is_readable_after_payload_retention(self):
        self.assert_completed_read('activated')

    def test_completed_rollback_admission_is_readable_after_payload_retention(self):
        self.assert_completed_read('rolled-back')

    def test_terminal_read_rejects_changed_or_incomplete_import_selection(self):
        item, _ = self.admitted_candidate('activated')
        for changed in ({**item, 'ci_run_attempt': '3'}, {**item, 'image_id': OLD},
                        {k: v for k, v in item.items() if k != 'sdk'}, {}):
            with self.subTest(changed=sorted(changed)):
                atomic(self.engine.path('imports', self.key), changed)
                with self.assertRaisesRegex(Denied, 'x-admitted-artifact-conflict'):
                    self.engine.admit(self.key)

    def test_unfinished_admission_still_checks_authority_and_archive(self):
        _, admission = self.admitted_candidate()
        with patch.object(self.engine, 'authority', wraps=self.engine.authority) as authority, \
                patch.object(self.engine, 'archive', wraps=self.engine.archive) as archive:
            self.assertEqual(self.engine.admit(self.key), admission)
        authority.assert_called_once()
        archive.assert_called_once()
        with patch.object(self.engine, 'authority', return_value={'changed': True}), \
                self.assertRaisesRegex(Denied, 'x-artifact-authority-changed'):
            self.engine.admit(self.key)
        self.engine.path('inbox', self.key + '-' + ATTEMPT, '.zip').unlink()
        with self.assertRaises(FileNotFoundError):
            self.engine.admit(self.key)

    def test_missing_terminal_receipt_cannot_bypass_missing_payload(self):
        self.admitted_candidate('activated')
        self.engine.path('receipts', self.key).unlink()
        with self.assertRaises(FileNotFoundError):
            self.engine.admit(self.key)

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
