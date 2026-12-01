"""Verify the complete extracted mode inventory against an exact pinned source tar."""
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tarfile

def _pinned(path, expected, limit):
    if not re.fullmatch(r'[0-9a-f]{64}', expected): raise ValueError('digest syntax')
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as stream:
        before=os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= limit: raise ValueError('file size or type')
        raw=stream.read(limit+1)
        after=os.fstat(stream.fileno()); named=os.stat(path,follow_symlinks=False)
        fields=('st_dev','st_ino','st_mode','st_size','st_mtime_ns','st_ctime_ns')
        if any(getattr(before,k)!=getattr(after,k) or getattr(before,k)!=getattr(named,k) for k in fields): raise ValueError('file changed')
    if len(raw)!=before.st_size or hashlib.sha256(raw).hexdigest()!=expected: raise ValueError('digest mismatch')
    return raw

def verify(archive, manifest, source, archive_sha, manifest_sha):
    raw=_pinned(archive,archive_sha,16*1024*1024)
    spec=json.loads(_pinned(manifest,manifest_sha,8*1024*1024))
    if type(spec) is not dict or type(spec.get('files')) is not dict: raise ValueError('manifest files')
    modes={}
    with tarfile.open(fileobj=io.BytesIO(raw),mode='r:gz') as tar:
        for member in tar:
            name=member.name
            if (not member.isfile() or not name or name.startswith('/') or
                str(PurePosixPath(name))!=name or '..' in PurePosixPath(name).parts or
                name in modes or member.mode & ~0o777): raise ValueError('unsafe tar member')
            modes[name]=member.mode
            if len(modes)>10000: raise ValueError('member limit')
    if set(modes)!=set(spec['files']): raise ValueError('tar inventory mismatch')
    root=Path(source)
    if not stat.S_ISDIR(root.lstat().st_mode): raise ValueError('source root')
    found={}
    for directory, dirs, files in os.walk(root,followlinks=False):
        for name in dirs:
            if not stat.S_ISDIR((Path(directory)/name).lstat().st_mode): raise ValueError('unsafe directory')
        for name in files:
            file=Path(directory)/name; info=file.lstat(); rel=file.relative_to(root).as_posix()
            if not stat.S_ISREG(info.st_mode): raise ValueError('unsafe file')
            found[rel]=stat.S_IMODE(info.st_mode)
            if len(found)>10000: raise ValueError('file limit')
    if found!=modes: raise ValueError('extracted mode inventory mismatch')
    return len(modes)

if __name__=='__main__':
    if len(sys.argv)!=6: raise SystemExit('usage: archive manifest source archive_sha manifest_sha')
    print('SOURCE_MODES_VERIFIED files='+str(verify(*sys.argv[1:])))
