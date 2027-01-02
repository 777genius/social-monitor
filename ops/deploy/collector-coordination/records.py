"""Immutable scheduler evidence; native state and terminal proofs stay unchanged."""
import hashlib
import json
import os
from pathlib import Path
import stat
from policy import canonical, need, sha


def identity(s):
    return (s.st_dev,s.st_ino,s.st_mode,s.st_uid,s.st_nlink,s.st_size,s.st_mtime_ns,s.st_ctime_ns)


class Record:
    def __init__(self,path,owner_uid=0):
        self.path=Path(path)
        need(stat.S_IMODE(self.path.lstat().st_mode)==0o700,'attempt-directory-private')
        for parent in (self.path,*self.path.parents):
            info=parent.lstat()
            need(stat.S_ISDIR(info.st_mode) and info.st_uid in (0,owner_uid)
                 and not info.st_mode & 0o022,'attempt-directory-custody')
        self.fd=os.open(self.path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        self.pinned=identity(os.fstat(self.fd))[:4];self.owner_uid=owner_uid

    def close(self):os.close(self.fd)

    def check(self):
        need(identity(self.path.lstat())[:4]==self.pinned==identity(os.fstat(self.fd))[:4],
             'attempt-directory-replaced')

    def read(self,name,with_mtime=False):
        need(name in ('state','started-state','coordination-started-state','coordination-binding.json',
                     'completion-proof','slot-seal','terminal-proof','result.json',
                     'failed-state','reconciliation.receipt','reconciliation-proof'),
             'attempt-evidence-name');self.check()
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=self.fd)
        try:
            before=os.fstat(fd)
            bound=65536 if name=='result.json' else 16384
            need(stat.S_ISREG(before.st_mode) and before.st_uid==self.owner_uid and before.st_nlink==1
                 and stat.S_IMODE(before.st_mode)==0o600 and 0<before.st_size<=bound,'attempt-evidence-custody')
            raw=os.read(fd,bound+1)
            need(len(raw)==before.st_size and identity(before)==identity(os.fstat(fd))
                 ==identity(os.stat(name,dir_fd=self.fd,follow_symlinks=False)),'attempt-evidence-changed')
            self.check();return (raw,before.st_mtime_ns//1000000000) if with_mtime else raw
        finally:os.close(fd)

    def create(self,name,raw):
        need(name in ('coordination-started-state','coordination-binding.json')
             and type(raw) is bytes and 0<len(raw)<=16384,'attempt-evidence-output');self.check()
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=self.fd)
        try:
            with os.fdopen(fd,'wb',closefd=False) as output:
                output.write(raw);output.flush();os.fsync(fd)
        finally:os.close(fd)
        os.fsync(self.fd);need(self.read(name)==raw,'attempt-evidence-write-changed')

    def freeze_started(self,source,expected_sha256,native_record=None):
        native_record=native_record or self
        original='state' if source=='main' else 'started-state';raw=native_record.read(original)
        mode=b'current-slot' if source=='main' else b'telegram-channel'
        need(raw.startswith(b'STARTED mode='+mode+b' ') and raw.endswith(b'\n') and raw.count(b'\n')==1
             and hashlib.sha256(raw).hexdigest()==expected_sha256,'native-started-state-binding')
        self.create('coordination-started-state',raw)
        need(native_record.read(original)==raw,'native-started-state-changed');return expected_sha256

    def write_binding(self,binding):
        need(hashlib.sha256(self.read('coordination-started-state')).hexdigest()==binding['started_sha256'],
             'binding-started-state-changed')
        self.create('coordination-binding.json',(canonical(binding)+'\n').encode());return sha(binding)

    def read_binding(self):
        raw=self.read('coordination-binding.json');value=json.loads(raw)
        need(raw==(canonical(value)+'\n').encode(),'binding-canonical-shape')
        need(hashlib.sha256(self.read('coordination-started-state')).hexdigest()==value['started_sha256'],
             'binding-started-state-changed');return value
