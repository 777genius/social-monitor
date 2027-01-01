"""Focused installer contract tests; native Linux Q qualification is separate."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import metadata_census
spec = importlib.util.spec_from_file_location('native_baseline_installer', HERE / 'native_baseline_installer.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class PublishTest(unittest.TestCase):
    def test_complete_publication_is_no_replace(self):
        with tempfile.TemporaryDirectory() as directory:
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                installer._publish(fd, b'first')
                with self.assertRaises(FileExistsError):
                    installer._publish(fd, b'second')
                self.assertEqual((Path(directory) / 'reddit-oauth-baseline.json').read_bytes(), b'first')
                self.assertEqual(os.listdir(directory), ['reddit-oauth-baseline.json'])
            finally:
                os.close(fd)

    def test_existing_symlink_is_not_followed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'target').write_bytes(b'unchanged')
            (root / 'reddit-oauth-baseline.json').symlink_to(root / 'target')
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                with self.assertRaises(FileExistsError):
                    installer._publish(fd, b'unsafe')
                self.assertEqual((root / 'target').read_bytes(), b'unchanged')
            finally:
                os.close(fd)


class SourceTest(unittest.TestCase):
    def test_census_is_compiled_only_after_source_pin_matches(self):
        path = Path('/fixed/metadata_census.py')
        raw = b'value = 42\n'
        op = SimpleNamespace(PINS={path: '0' * 64}, MAX_JSON=1000)
        route = SimpleNamespace(c=SimpleNamespace(public=lambda *args, **kwargs: raw))
        with self.assertRaisesRegex(ValueError, 'source pin changed'):
            installer._load_verified_census(route, op, path)
        op.PINS[path] = hashlib.sha256(raw).hexdigest()
        self.assertEqual(installer._load_verified_census(route, op, path).value, 42)


class CaptureTest(unittest.TestCase):
    def test_lock_q_ownership_and_pins_gate_publication(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            raw = b'pinned source'
            names = ('native_baseline_installer.py', 'metadata_census.py', 'metadata-census.sql')
            events = []
            baseline = {'version': 1, 'server_major': 18, 'database': 'test', 'database_oid': 1,
                        'system_identifier': '1', 'session_user': 'postgres', 'roles': [],
                        'memberships': [], 'definers': [], 'triggers': [], 'receipt': None}
            class Route:
                fd = 9
                c = SimpleNamespace(public=lambda *a, **k: raw, directory=lambda _: None)
                def lock(self): events.append('lock')
                def pins(self): events.append('pins')
                def q_peer(self, _):
                    events.append('q')
                    return SimpleNamespace(stdout=json.dumps({'receipt_census': baseline}).encode())
                def q_owned(self, _): return self.owned
            r = Route()
            r.owned = True
            op = SimpleNamespace(FixedRoute=Route, LIB=root, STATE=root, MAX_JSON=100000,
                                 PINS={root / n: hashlib.sha256(raw).hexdigest() for n in names},
                                 encoded=lambda obj: (json.dumps(obj, sort_keys=True) + '\n').encode())
            partial = SimpleNamespace(base=SimpleNamespace(QUERY=root / 'query',
                projection=SimpleNamespace(_parse_capture=lambda _: {})),
                fresh=lambda *_args, **_kwargs: events.append('fresh'),
                _admission_metadata=lambda *_: events.append('metadata'))
            def publish(_, payload):
                events.append('publish')
                self.assertEqual(json.loads(payload)['census'], baseline)
            with patch.dict(sys.modules, {'physical_operator_epoch': op, 'partial_recovery_closure': partial}), \
                 patch.object(installer, '__file__', str(root / names[0])), \
                 patch.object(installer, '_load_verified_census', return_value=metadata_census), \
                 patch.object(metadata_census, 'compose_coherent_query', return_value=b'query'), \
                 patch.object(installer.os, 'geteuid', return_value=0), \
                 patch.object(installer.os, 'fstat', return_value=SimpleNamespace(st_uid=0, st_gid=0, st_mode=0o700)), \
                 patch.object(installer, '_publish', side_effect=publish):
                installer.install_baseline(r)
                self.assertEqual(events, ['lock', 'pins', 'fresh', 'lock', 'q', 'metadata',
                                          'fresh', 'lock', 'pins', 'lock', 'publish'])
                events.clear()
                r.owned = False
                with self.assertRaisesRegex(ValueError, 'ownership uncertain'):
                    installer.install_baseline(r)
                self.assertNotIn('publish', events)
                events.clear()
                r.owned = True
                baseline['receipt'] = {}
                with self.assertRaisesRegex(ValueError, 'pre-migration census required'):
                    installer.install_baseline(r)
                self.assertNotIn('publish', events)
                baseline['receipt'] = None
                events.clear()
                op.PINS[root / names[2]] = '0' * 64
                with self.assertRaisesRegex(ValueError, 'source pin changed'):
                    installer.install_baseline(r)
                self.assertNotIn('q', events)
                self.assertNotIn('publish', events)


if __name__ == '__main__':
    unittest.main()
