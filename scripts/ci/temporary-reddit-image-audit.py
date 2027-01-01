#!/usr/bin/env python3
"""Audit one Docker-save gzip stream without Docker or extracting files."""
import gzip
import hashlib
import json
import os
from pathlib import PurePosixPath
import subprocess
import sys
import tarfile

SHA='0b34e5b9d0deee87368082b1d8ce1e4bcb770e85'
BACKEND_SHA='f2ad2e70e953681610523c214e1eaa7f84193a56cd16c164c19ae713f6b24579'
TAG='ghcr.io/777genius/social-monitor-backend:selfhost-preview-20261018'
REPO=os.environ['SOURCE_ROOT']
FILES=['scripts/import-reddit-oauth-prepared.ts', *['scripts/lib/'+x+'.ts' for x in (
'reddit-oauth-prepared-plan','reddit-oauth-prepared-fetcher','reddit-oauth-native-manifest',
'reddit-oauth-native-writer','reddit-oauth-native-guard','reddit-oauth-utc-day',
'reddit-historical-atomic-projection','reddit-historical-missing-only')]]


def need(condition, msg):
    if not condition: raise ValueError(msg)


def normal(name):
    p=PurePosixPath(name.removeprefix('./'))
    need(not p.is_absolute() and '..' not in p.parts, 'unsafe tar member')
    return str(p)


class HashReader:
    def __init__(self, stream): self.stream=stream; self.hash=hashlib.sha256()
    def read(self, size=-1):
        data=self.stream.read(size);self.hash.update(data);return data


def main():
    compressed=HashReader(sys.stdin.buffer)
    inflated=gzip.GzipFile(fileobj=compressed,mode='rb')
    watched={'app/'+f for f in FILES}|{'app/dist/'+f[:-3]+'.js' for f in FILES}
    layers={}; manifests=[]; configs={}; layer_actions={}
    with tarfile.open(fileobj=inflated,mode='r|') as archive:
        for item in archive:
            name=normal(item.name)
            if not item.isfile(): continue
            if name=='manifest.json':
                need(item.size<=1024*1024,'manifest too large');manifests.append(json.load(archive.extractfile(item)))
                continue
            is_blob=name.startswith('blobs/sha256/')
            if not (is_blob or name.endswith('/layer.tar') or name=='layer.tar' or name.endswith('.json')):
                continue
            need(name not in layers and name not in configs,'duplicate image member')
            source=archive.extractfile(item)
            prefix=source.read(min(512,item.size))
            if name.endswith('.json') or prefix.lstrip().startswith(b'{'):
                need(item.size<=16*1024*1024,'metadata too large')
                data=prefix+source.read()
                if is_blob: need(hashlib.sha256(data).hexdigest()==name.split('/')[-1], 'metadata blob digest mismatch')
                configs[name]=data
                continue
            class PrefixReader:
                def __init__(self, first, remainder): self.first=first; self.remainder=remainder
                def read(self, size=-1):
                    if not self.first: return self.remainder.read(size)
                    if size<0:
                        result=self.first+self.remainder.read();self.first=b'';return result
                    result=self.first[:size];self.first=self.first[len(result):]
                    return result if len(result)==size else result+self.remainder.read(size-len(result))
            reader=HashReader(PrefixReader(prefix,source)); actions=[]
            with tarfile.open(fileobj=reader,mode='r|') as layer:
                for entry in layer:
                    path=normal(entry.name); p=PurePosixPath(path); base=p.name; parent=str(p.parent)
                    if base=='.wh..wh..opq': actions.append(('opaque',parent,None))
                    elif base.startswith('.wh.'): actions.append(('delete',str(p.parent/base[4:]),None))
                    elif path in watched:
                        need(entry.isfile() and entry.size<=16*1024*1024,'watched entry unsafe')
                        actions.append(('file',path,layer.extractfile(entry).read()))
                    elif any(w.startswith(path+'/') for w in watched):
                        need(entry.isdir(),'watched parent is not directory')
            while reader.read(1024*1024): pass
            digest=reader.hash.hexdigest()
            if is_blob: need(digest==name.split('/')[-1], 'layer blob digest mismatch')
            layers[name]='sha256:'+digest;layer_actions[name]=actions
    while inflated.read(1024*1024): pass
    while compressed.read(1024*1024): pass
    need(compressed.hash.hexdigest()==BACKEND_SHA,'backend archive SHA mismatch')
    need(len(manifests)==1 and len(manifests[0])==1,'image manifest mismatch')
    manifest=manifests[0][0];need(TAG in (manifest.get('RepoTags') or []),'tag mismatch')
    config_name=normal(manifest['Config']); config_bytes=configs[config_name];config_sha=hashlib.sha256(config_bytes).hexdigest()
    need(config_name in (config_sha+'.json','blobs/sha256/'+config_sha),'config digest mismatch')
    config=json.loads(config_bytes)
    need(config.get('os')=='linux' and config.get('architecture')=='amd64','platform mismatch')
    need((config.get('config',{}).get('Labels') or {}).get('org.opencontainers.image.revision')==SHA,'revision mismatch')
    layer_names=[normal(x) for x in manifest['Layers']]
    need(len(layer_names)==len(set(layer_names)) and all(n in layers for n in layer_names),'layer inventory mismatch')
    need([layers[n] for n in layer_names]==config.get('rootfs',{}).get('diff_ids'),'layer digest mismatch')
    found={}
    for name in layer_names:
        for kind,path,data in layer_actions[name]:
            if kind=='opaque': found={k:v for k,v in found.items() if not k.startswith(path+'/')}
            elif kind=='delete': found={k:v for k,v in found.items() if k!=path and not k.startswith(path+'/')}
            else: found[path]=data
    for source in FILES:
        data=found.get('app/'+source); need(data is not None,'source missing: '+source)
        expected=subprocess.check_output(['git','-C',REPO,'show',SHA+':'+source])
        need(data==expected,'source differs: '+source)
        print('SOURCE_OK',source,hashlib.sha256(data).hexdigest())
        js='app/dist/'+source[:-3]+'.js'; need(js in found and found[js],'compiled missing: '+js)
        print('COMPILED_PRESENT',js,hashlib.sha256(found[js]).hexdigest())
    print('ARCHIVE_SHA256',BACKEND_SHA)
    print('IMAGE_CONFIG_SHA256',config_sha)
    print('IMAGE_ENTRYPOINT',json.dumps(config.get('config',{}).get('Entrypoint')))
    print('IMAGE_CMD',json.dumps(config.get('config',{}).get('Cmd')))
    print('REVISION',SHA,'ARCH amd64')
    print('LIMIT: source equality and compiled presence do not prove compiled semantic equivalence, production installation, or native admission')


if __name__=='__main__':
    try: main()
    except Exception as e:
        print('REFUSED:',type(e).__name__,str(e),file=sys.stderr);sys.exit(1)
