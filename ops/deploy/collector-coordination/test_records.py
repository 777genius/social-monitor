import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from policy import Refusal
from records import Record

HERE=Path(__file__).resolve().parent


class RecordTests(unittest.TestCase):
    def setUp(self):
        self.scratch=tempfile.TemporaryDirectory(prefix='TEST-started-',dir=HERE)
        self.root=Path(self.scratch.name);self.record=Record(self.root,owner_uid=os.geteuid())

    def tearDown(self):self.record.close();self.scratch.cleanup()

    def write(self,name,raw):
        p=self.root/name;p.write_bytes(raw);p.chmod(0o600)

    def test_main_started_survives_native_terminal_replacement(self):
        raw=b'STARTED mode=current-slot date=2026-12-05 artifact=TEST-only\n'
        self.write('state',raw);digest=hashlib.sha256(raw).hexdigest()
        self.record.freeze_started('main',digest);self.write('state',b'COMPLETED_VALIDATED\n')
        binding={'started_sha256':digest,'invocation':'1'*32,'executor':{'invocation':'2'*32}}
        self.record.write_binding(binding)
        self.assertEqual(self.record.read_binding(),binding)
        self.assertEqual(self.record.read('coordination-started-state'),raw)

    def test_tg_uses_native_started_state(self):
        raw=b'STARTED mode=telegram-channel date=2026-12-05 artifact=TEST-only\n'
        self.write('started-state',raw);self.write('state',b'UNRESOLVED\n')
        self.record.freeze_started('hiaimediaen',hashlib.sha256(raw).hexdigest())
        self.assertEqual(self.record.read('coordination-started-state'),raw)

    def test_wrong_digest_and_second_freeze_cannot_overwrite(self):
        raw=b'STARTED mode=current-slot date=2026-12-05\n';self.write('state',raw)
        with self.assertRaises(Refusal):self.record.freeze_started('main','0'*64)
        digest=hashlib.sha256(raw).hexdigest();self.record.freeze_started('main',digest)
        with self.assertRaises(FileExistsError):self.record.freeze_started('main',digest)

    def test_fifo_and_symlink_refuse_without_blocking(self):
        os.mkfifo(self.root/'state',0o600)
        with self.assertRaises(Refusal):self.record.freeze_started('main','0'*64)
        (self.root/'state').unlink();(self.root/'state').symlink_to('elsewhere')
        with self.assertRaises(OSError):self.record.freeze_started('main','0'*64)

    def test_reconciliation_files_require_private_stable_single_link_custody(self):
        for name in ('failed-state','reconciliation.receipt','reconciliation-proof'):
            self.write(name,b'evidence\n')
            self.assertEqual(self.record.read(name),b'evidence\n')
            (self.root/name).chmod(0o644)
            with self.assertRaises(Refusal):self.record.read(name)
            (self.root/name).chmod(0o600)
            link=self.root/(name+'.extra')
            os.link(self.root/name,link)
            with self.assertRaises(Refusal):self.record.read(name)
            link.unlink()
