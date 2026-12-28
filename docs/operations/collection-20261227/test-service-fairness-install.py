#!/usr/bin/env python3
"""Exercise the built installer on exact captures under synthetic paths only."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
CAPTURE = Path(os.environ.get('SERVICE_FAIRNESS_CAPTURE', '/nonexistent'))
BUNDLE = Path(os.environ.get('SERVICE_FAIRNESS_BUNDLE', '/nonexistent'))
spec = importlib.util.spec_from_file_location('fairness_verify', HERE / 'verify-service-fairness-cascade.py')
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


@unittest.skipUnless(CAPTURE.is_dir() and BUNDLE.is_dir(), 'exact capture and bundle required')
class ServiceFairnessInstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='TEST-fairness-install-', dir=HERE)
        self.root = Path(self.temp.name)
        spec = importlib.util.spec_from_file_location('fairness_install', BUNDLE / 'installer.py')
        self.installer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.installer)
        self.files, self.paths = [], {}
        bundle = json.loads((BUNDLE / 'bundle.json').read_text())
        contents = {item['path']: item['content'].encode() for item in bundle['files']}
        self.assertEqual(set(contents), {'/' + item[0] for item in verifier.FILES.values()})
        for name, (relative, before, after) in verifier.FILES.items():
            raw = (CAPTURE / (name + '-before')).read_bytes()
            replacement = contents['/' + relative]
            self.assertEqual(hashlib.sha256(raw).hexdigest(), before)
            self.assertEqual(hashlib.sha256(replacement).hexdigest(), after)
            mode, allowed_before, allowed_after = self.installer.ALLOWED['/' + relative]
            self.assertEqual((allowed_before, allowed_after), (before, after))
            path = self.root / name
            path.write_bytes(raw)
            path.chmod(mode)
            self.paths[name] = path
            self.files.append((path, mode, before, replacement))

    def tearDown(self):
        self.temp.cleanup()

    def pins(self):
        for parent, child in (('hook', 'ledger'), ('router', 'hook'), ('extra', 'hook'),
                              ('physical', 'router'), ('stage', 'physical')):
            digest = hashlib.sha256(self.paths[child].read_bytes()).hexdigest().encode()
            self.assertIn(digest, self.paths[parent].read_bytes(), (parent, child))

    def test_install_closes_every_pin(self):
        calls = []
        def observe():
            self.pins()
            calls.append(1)
        self.installer.install(self.files, self.root/'backup', observe, owner=os.geteuid())
        self.assertEqual(len(calls), 3)
        self.assertTrue((self.root/'backup'/'COMMITTED').is_file())
        for name, (_, _, expected) in verifier.FILES.items():
            self.assertEqual(hashlib.sha256(self.paths[name].read_bytes()).hexdigest(), expected)

    def test_failed_final_observation_restores_every_preimage(self):
        calls = []
        def observe():
            self.pins()
            calls.append(1)
            if len(calls) == 3:raise ValueError('synthetic final admission failure')
        with self.assertRaisesRegex(ValueError, 'synthetic final admission failure'):
            self.installer.install(self.files, self.root/'backup', observe, owner=os.geteuid())
        self.assertEqual(len(calls), 4)
        self.assertTrue((self.root/'backup'/'ROLLED_BACK').is_file())
        for name, (_, expected, _) in verifier.FILES.items():
            self.assertEqual(hashlib.sha256(self.paths[name].read_bytes()).hexdigest(), expected)


if __name__ == '__main__':
    unittest.main()
