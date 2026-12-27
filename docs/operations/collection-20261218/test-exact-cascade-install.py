#!/usr/bin/env python3
"""Exercise actual captured bytes against synthetic files, never host paths."""
import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

HERE=Path(__file__).resolve().parent
CAPTURE=Path(os.environ.get('SOCIAL_CASCADE_CAPTURE_DIR', '/nonexistent'))


def load(name, file):
    spec=importlib.util.spec_from_file_location(name,HERE/file)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    return module


installer=load('cascade_install','install-cascade.py')
verifier=load('cascade_verifier','verify-reconciliation-cascade.py')


@unittest.skipUnless(CAPTURE.is_dir(), 'explicit exact source capture is required')
class ExactCascadeInstallationTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='TEST-exact-cascade-',dir=HERE)
        self.root=Path(self.temp.name);self.paths={};self.files=[]
        for name, (relative,before,after) in verifier.FILES.items():
            old=(CAPTURE/(name+'-combined-before')).read_bytes()
            new=(CAPTURE/(name+'-combined-after')).read_bytes()
            self.assertEqual(hashlib.sha256(old).hexdigest(),before)
            self.assertEqual(hashlib.sha256(new).hexdigest(),after)
            mode=installer.ALLOWED['/'+relative][0]
            path=self.root/name;path.write_bytes(old);path.chmod(mode)
            self.paths[name]=path;self.files.append((path,mode,before,new))

    def tearDown(self):self.temp.cleanup()

    def pins(self):
        h=lambda name:hashlib.sha256(self.paths[name].read_bytes()).hexdigest().encode()
        for parent,children in (('hook',('coordinator','records','terminal_evidence')),
                                ('router',('hook','policy')),('extra',('hook',)),
                                ('physical',('policy','router')),('stage',('physical',))):
            for child in children:
                self.assertIn(h(child),self.paths[parent].read_bytes(),(parent,child))

    def test_whole_actual_cascade_and_reverse(self):
        calls=[]
        def observe():self.pins();calls.append(1)
        installer.install(self.files,self.root/'backup',observe,owner=os.geteuid())
        self.assertEqual(len(calls),3)
        for name,(_,_,after) in verifier.FILES.items():
            self.assertEqual(hashlib.sha256(self.paths[name].read_bytes()).hexdigest(),after)

    def test_failed_final_native_observation_rolls_back_exact_preimages(self):
        calls=[]
        def observe():
            self.pins();calls.append(1)
            if len(calls)==3:raise ValueError('synthetic native failure')
        with self.assertRaises(ValueError):
            installer.install(self.files,self.root/'backup',observe,owner=os.geteuid())
        self.assertEqual(len(calls),4)
        for name,(_,before,_) in verifier.FILES.items():
            self.assertEqual(hashlib.sha256(self.paths[name].read_bytes()).hexdigest(),before)


if __name__=='__main__':unittest.main()
