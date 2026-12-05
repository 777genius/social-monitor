import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal
import preflight
from install import MACHINE_ID
from test_admission import FIXTURE


class PreflightRegressionTests(unittest.TestCase):
    def test_fifo_without_writer_refuses_in_a_bounded_real_process(self):
        with tempfile.TemporaryDirectory(prefix='TEST-preliminary-fifo-') as directory:
            fifo = Path(directory) / 'managed-fifo';os.mkfifo(fifo, 0o600)
            program = ('import sys; from pathlib import Path; sys.path.insert(0,sys.argv[1]); '
                       'import preflight; preflight.private_ancestry=lambda path:None; preflight.pin(Path(sys.argv[2]))')
            result = subprocess.run([sys.executable, '-I', '-B', '-c', program,
                                     str(Path(__file__).resolve().parent), str(fifo)],
                                    capture_output=True, timeout=2, env={'PATH': '/usr/bin:/bin'})
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b'preflight-file-custody', result.stderr)

    def test_capture_rejects_wrong_effective_basic_file_before_runtime_reads(self):
        wrong = FIXTURE.replace(b'/etc/nginx/auth/admin.htpasswd', b'/unused-other-file')
        with tempfile.TemporaryDirectory(prefix='TEST-preliminary-capture-') as directory:
            lock = Path(directory) / 'lock';lock.write_bytes(b'')
            def pin(path):
                if str(path) == preflight.PATHS['config']:return {}, wrong
                return {}, b'existing:opaque-synthetic-hash\n'
            original_read = Path.read_text
            def read_text(path, *args, **kwargs):
                return MACHINE_ID if str(path) == '/etc/machine-id' else original_read(path, *args, **kwargs)
            with patch.object(preflight.os, 'geteuid', return_value=0), patch.object(Path, 'read_text', read_text), \
                    patch.object(preflight, 'pin', side_effect=pin), \
                    patch.object(preflight, 'open_pinned', side_effect=lambda _: (os.open(lock, os.O_RDWR), b'')), \
                    patch.object(preflight, 'active_basic_metadata') as active, \
                    patch.object(preflight.frontend, 'read_frontend') as frontend:
                with self.assertRaisesRegex(Refusal, 'basic-active-reference-changed'):
                    preflight.capture('new_test_user')
                active.assert_not_called();frontend.assert_not_called()
