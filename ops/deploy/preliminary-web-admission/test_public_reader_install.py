import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal
import public_reader_admission as reader
from install import MACHINE_ID, digest
from test_public_reader import FIXTURE


class PublicReaderInstallTests(unittest.TestCase):
    def exercise(self, mode):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = {'config': root / 'config', 'entrypoint': root / 'bootstrap', 'lock': root / 'lock'}
            basic_guard = f'test "$(sha256sum /run/secrets/admin.htpasswd)" = {"b" * 64}\n'.encode()
            original = {'config': FIXTURE, 'entrypoint': basic_guard + (f'test "$(sha256sum /etc/nginx/conf.d/default.conf)" = {digest(FIXTURE)}\n').encode(), 'lock': b''}
            for name, path in files.items():path.write_bytes(original[name])
            identities = {name: (p.stat().st_dev, p.stat().st_ino) for name, p in files.items()}
            commands = []
            def pin(path):
                name = 'config' if str(path) == reader.CONFIG else 'entrypoint' if str(path) == reader.BOOTSTRAP else 'lock'
                p = files[name]
                return {'path': str(p), 'identity': list(identities[name]), 'sha256': digest(p.read_bytes())}, p.read_bytes()
            def opened(spec):return os.open(spec['path'], os.O_RDWR), Path(spec['path']).read_bytes()
            def run(args, *, stage):
                commands.append((args, stage))
                if stage == mode:raise Refusal('synthetic-' + stage)
                return b'same-frontend-identity'
            original_read = Path.read_text
            def read_text(path, *args, **kwargs):return MACHINE_ID if str(path) == '/etc/machine-id' else original_read(path, *args, **kwargs)
            with patch.object(reader.os, 'geteuid', return_value=0), patch.object(Path, 'read_text', read_text), \
                    patch.object(reader, 'private_ancestry'), patch.object(reader, 'pin', side_effect=pin), \
                    patch.object(reader, 'open_pinned', side_effect=opened), patch.object(reader, 'recheck_names'), \
                    patch.object(reader, 'run', side_effect=run):
                if mode == 'success':reader.install_reader(digest(FIXTURE), *identities['config'], root / 'result')
                else:
                    with self.assertRaises(Refusal):reader.install_reader(digest(FIXTURE), *identities['config'], root / 'result')
            for name, path in files.items():self.assertEqual((path.stat().st_dev, path.stat().st_ino), identities[name])
            reloads = [args for args, _ in commands if args[-2:] == ['-s', 'reload']]
            if mode == 'public-reader-candidate-nginx-test':
                for name in ('config', 'entrypoint'):self.assertEqual(files[name].read_bytes(), original[name])
                self.assertFalse(reloads)
            else:
                self.assertEqual(files['config'].read_bytes(), reader.transform(FIXTURE))
                self.assertEqual(len(reloads), 1)
            self.assertTrue(files['entrypoint'].read_bytes().startswith(basic_guard))
            self.assertFalse(any('--force-recreate' in args for args, _ in commands))
            self.assertEqual((root / 'result' / 'receipt.json').exists(), mode == 'success')

    def test_success_one_normal_reload_no_recreate_and_basic_guard_preserved(self):self.exercise('success')
    def test_validation_failure_restores_config_and_optional_guard_without_reload(self):self.exercise('public-reader-candidate-nginx-test')
    def test_unknown_reload_keeps_candidates_without_retry_or_restore(self):self.exercise('public-reader-nginx-reload')
