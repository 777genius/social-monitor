"""Real separate native/sidecar trees; native unopened directory stays exact."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest

import coordinator
from records import Record
from terminal_evidence import digest

HERE=Path(__file__).resolve().parent


class TerminalIOTests(unittest.TestCase):
    def test_tg_finish_reads_immutable_started_from_separate_sidecar(self):
        with tempfile.TemporaryDirectory(prefix='TEST-terminal-io-',dir=HERE) as tmp:
            native_path=Path(tmp)/'native';sidecar_path=Path(tmp)/'sidecar'
            native_path.mkdir(mode=0o700);sidecar_path.mkdir(mode=0o700)
            def write(path,name,raw):
                p=path/name;p.write_bytes(raw);p.chmod(0o600)
            started=b'STARTED mode=telegram-channel date=2026-12-05 artifact=TEST-owned-fixture\n'
            write(native_path,'started-state',started)
            state=('COMPLETED_VALIDATED mode=telegram-channel date=2026-12-05 artifact=TEST-owned-fixture '
                   'release_sha256='+'b'*64+'\n').encode()
            result=b'{"status":"partial"}'
            binding={'source':'hiaimediaen','artifact':'TEST-owned-fixture','attempt':'TEST-native',
                     'started_sha256':digest(started),'release_sha256':'b'*64}
            proof=json.dumps({'attemptId':'TEST-native','startedStateSha256':digest(started),
                              'stateSha256':digest(state),'resultSha256':digest(result),
                              'releaseSha256':'b'*64,'completedAt':90}).encode()
            for name,raw in (('state',state),('result.json',result),('terminal-proof',proof)):
                write(native_path,name,raw)
            native=Record(native_path,os.geteuid());sidecar=Record(sidecar_path,os.geteuid())
            try:
                sidecar.freeze_started('hiaimediaen',digest(started),native)
                sidecar.write_binding(binding)
                receipt=coordinator.terminal_receipt(native,sidecar,binding,100)
                self.assertEqual((receipt['status'],receipt['completed_at']),('PARTIAL',90))
                self.assertFalse((native_path/'coordination-started-state').exists())
                self.assertFalse((native_path/'coordination-binding.json').exists())
            finally:sidecar.close();native.close()

    def test_main_freeze_preserves_native_exact_unopened_set(self):
        with tempfile.TemporaryDirectory(prefix='TEST-unopened-io-',dir=HERE) as tmp:
            native_path=Path(tmp)/'native';sidecar_path=Path(tmp)/'sidecar'
            native_path.mkdir(mode=0o700);sidecar_path.mkdir(mode=0o700)
            raw=b'STARTED mode=current-slot date=2026-12-05\n'
            for name,data in (('state',raw),('generation-role',b'{"role":"TEST"}\n')):
                p=native_path/name;p.write_bytes(data);p.chmod(0o600)
            native=Record(native_path,os.geteuid());sidecar=Record(sidecar_path,os.geteuid())
            try:
                sidecar.freeze_started('main',digest(raw),native)
                self.assertEqual({p.name for p in native_path.iterdir()},{'state','generation-role'})
            finally:sidecar.close();native.close()
