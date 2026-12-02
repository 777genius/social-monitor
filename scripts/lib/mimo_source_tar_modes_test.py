import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest import mock
from types import SimpleNamespace
import mimo_source_tar_modes as gate

def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()

class ModeGateTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.archive=self.root/'source.tgz';self.manifest=self.root/'manifest.json';self.source=self.root/'source';self.source.mkdir()
        (self.source/'one').write_bytes(b'one'); (self.source/'one').chmod(0o644)
        (self.source/'sub').mkdir();(self.source/'sub/two').write_bytes(b'two');(self.source/'sub/two').chmod(0o755)
        self.manifest.write_text(json.dumps({'files':{'one':'a','sub/two':'b'}}))
        self.make_archive([('one',b'one',0o644),('sub/two',b'two',0o755)])
    def make_archive(self,rows):
        with tarfile.open(self.archive,'w:gz') as tar:
            for name,data,mode in rows:
                entry=tarfile.TarInfo(name);entry.mode=mode
                if data is None: entry.type=tarfile.SYMTYPE;entry.linkname='one';tar.addfile(entry)
                else: entry.size=len(data);tar.addfile(entry,io.BytesIO(data))
    def check(self): return gate.verify(self.archive,self.manifest,self.source,sha(self.archive),sha(self.manifest))
    def test_exact(self): self.assertEqual(self.check(),2)
    def test_mode_drift(self):
        (self.source/'one').chmod(0o600)
        with self.assertRaisesRegex(ValueError,'mode inventory'): self.check()
    def test_extra_extracted_file(self):
        (self.source/'extra').write_bytes(b'x')
        with self.assertRaisesRegex(ValueError,'mode inventory'): self.check()
    def test_extra_tar_file(self):
        self.make_archive([('one',b'one',0o644),('sub/two',b'two',0o755),('extra',b'x',0o644)])
        with self.assertRaisesRegex(ValueError,'tar inventory'): self.check()
    def test_missing_extracted_file(self):
        (self.source/'one').unlink()
        with self.assertRaisesRegex(ValueError,'mode inventory'): self.check()
    def test_missing_tar_file(self):
        self.make_archive([('one',b'one',0o644)])
        with self.assertRaisesRegex(ValueError,'tar inventory'): self.check()
    def test_renamed_tar_file(self):
        self.make_archive([('renamed',b'one',0o644),('sub/two',b'two',0o755)])
        with self.assertRaisesRegex(ValueError,'tar inventory'): self.check()
    def test_traversal_tar_file(self):
        self.make_archive([('../one',b'one',0o644),('sub/two',b'two',0o755)])
        with self.assertRaisesRegex(ValueError,'unsafe tar'): self.check()
    def test_duplicate_tar_file(self):
        self.make_archive([('one',b'one',0o644),('one',b'one',0o644),('sub/two',b'two',0o755)])
        with self.assertRaisesRegex(ValueError,'unsafe tar'): self.check()
    def test_tar_symlink(self):
        self.make_archive([('one',None,0o644),('sub/two',b'two',0o755)])
        with self.assertRaisesRegex(ValueError,'unsafe tar'): self.check()
    def test_source_symlink(self):
        (self.source/'one').unlink();(self.source/'one').symlink_to('sub/two')
        with self.assertRaisesRegex(ValueError,'unsafe file'): self.check()
    def test_extra_empty_directory(self):
        (self.source/'extra').mkdir()
        with self.assertRaisesRegex(ValueError,'directory inventory'): self.check()
    def test_directory_symlink(self):
        (self.source/'sub/two').unlink(); (self.source/'sub').rmdir(); (self.source/'sub').symlink_to(self.root)
        with self.assertRaisesRegex(ValueError,'unsafe file'): self.check()
    def test_directory_read_failure(self):
        with mock.patch.object(gate.os,'listdir',side_effect=PermissionError('synthetic denial')):
            with self.assertRaises(PermissionError): self.check()
    def test_directory_identity_changes_during_walk(self):
        original=gate.os.stat; calls=0
        def changed(name,*args,**kwargs):
            nonlocal calls
            result=original(name,*args,**kwargs)
            if name=='sub':
                calls+=1
                if calls==2:
                    keys=('st_dev','st_ino','st_mode','st_size','st_mtime_ns','st_ctime_ns')
                    values={k:getattr(result,k) for k in keys}; values['st_ino']+=1
                    return SimpleNamespace(**values)
            return result
        with mock.patch.object(gate.os,'stat',side_effect=changed):
            with self.assertRaisesRegex(ValueError,'directory changed'): self.check()
    def test_wrong_digest(self):
        with self.assertRaisesRegex(ValueError,'digest mismatch'): gate.verify(self.archive,self.manifest,self.source,'0'*64,sha(self.manifest))
    def test_oversized_archive(self):
        with self.archive.open('wb') as output: output.truncate(16*1024*1024+1)
        with self.assertRaisesRegex(ValueError,'file size or type'): gate.verify(self.archive,self.manifest,self.source,'0'*64,sha(self.manifest))
    def test_archive_symlink(self):
        alias=self.root/'alias'; alias.symlink_to(self.archive)
        with self.assertRaises(OSError): gate.verify(alias,self.manifest,self.source,sha(self.archive),sha(self.manifest))

if __name__=='__main__': unittest.main()
