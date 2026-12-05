import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal
import caddy_admission as edge
from install import MACHINE_ID, digest
from test_caddy_admission import FIXTURE


class CaddyInstallTests(unittest.TestCase):
    def exercise(self, mode):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory);live = root / 'project.caddy';live.write_bytes(FIXTURE)
            lock = root / 'lock';lock.write_bytes(b'')
            identity = (live.stat().st_dev, live.stat().st_ino)
            commands = []
            def pin(path):
                source = lock if 'controller.lock' in str(path) else live;s = source.stat()
                return {'path': str(source), 'identity': [s.st_dev, s.st_ino], 'sha256': digest(source.read_bytes())}, source.read_bytes()
            def opened(spec):return os.open(spec['path'], os.O_RDWR), Path(spec['path']).read_bytes()
            def run(args, *, stage):
                commands.append((args, stage))
                if mode == stage:raise Refusal('synthetic-' + stage)
                return b''
            original_read = Path.read_text
            def read_text(path, *args, **kwargs):
                return MACHINE_ID if str(path) == '/etc/machine-id' else original_read(path, *args, **kwargs)
            with patch.object(edge.os, 'geteuid', return_value=0), patch.object(Path, 'read_text', read_text), \
                    patch.object(edge, 'private_ancestry'), patch.object(edge, 'pin', side_effect=pin), \
                    patch.object(edge, 'open_pinned', side_effect=opened), patch.object(edge, 'recheck_names'), \
                    patch.object(edge, 'adapted', return_value={}), patch.object(edge, 'verify_compiled_policy'), \
                    patch.object(edge, 'run', side_effect=run):
                if mode != 'success':
                    with self.assertRaises(Refusal):edge.install_edge(digest(FIXTURE), *identity, root / 'result')
                else:edge.install_edge(digest(FIXTURE), *identity, root / 'result')
            self.assertEqual((live.stat().st_dev, live.stat().st_ino), identity)
            self.assertEqual((root / 'result' / 'original.caddy').read_bytes(), FIXTURE)
            reloads = [args for args, _ in commands if args[:2] == ['systemctl', 'reload']]
            if mode in ('caddy-candidate-validate', 'caddy-main-validate'):
                self.assertEqual(live.read_bytes(), FIXTURE);self.assertFalse(reloads)
            else:
                self.assertEqual(live.read_bytes(), edge.transform(FIXTURE))
                self.assertEqual(reloads, [['systemctl', 'reload', 'caddy.service']])
                self.assertTrue((root / 'result' / 'reload-intent.json').exists())
            if mode == 'success':
                self.assertIn('awaiting-normal-origin-verification', json.loads((root / 'result' / 'receipt.json').read_text())['status'])
            else:self.assertFalse((root / 'result' / 'receipt.json').exists())

    def test_success_one_normal_reload_same_inode(self):self.exercise('success')
    def test_candidate_failure_no_reload(self):self.exercise('caddy-candidate-validate')
    def test_full_main_failure_restores_before_reload(self):self.exercise('caddy-main-validate')
    def test_unknown_reload_keeps_candidate_no_retry_or_restore(self):self.exercise('caddy-reload')
