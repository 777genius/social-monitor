"""Mode-specific retained native proof linkage; no provider payload retention."""
import hashlib
import json
import os
import re
import stat

from policy import need, sha


def digest(raw):return hashlib.sha256(raw).hexdigest()


def fields(raw):
    need(type(raw) is bytes and raw.endswith(b'\n') and raw.count(b'\n')==1,'native-terminal-line')
    words=raw.decode('ascii').rstrip('\n').split(' ')
    need(all('=' in word for word in words[1:]),'native-terminal-fields')
    pairs=[word.split('=',1) for word in words[1:]];values=dict(pairs)
    need(len(values)==len(pairs),'native-terminal-duplicate-fields')
    return words[0],values


def main_proof(binding,started,state,proof,seal,artifact_sha,now):
    status,values=fields(state);_,initial=fields(started)
    need(status in ('COMPLETED_VALIDATED','COMPLETED_PARTIAL') and values.get('mode')=='current-slot'
         and values.get('artifact')==initial.get('artifact')==binding['artifact']
         and values.get('date')==initial.get('date') and values.get('slot')==initial.get('slot')
         and values.get('exit')=='0','main-terminal-identity')
    expected=f'sha256={digest(state)} artifact_sha256={artifact_sha}\n'.encode()
    need(proof==expected and seal==f'state_sha256={digest(state)} proof_sha256={digest(proof)}\n'.encode(),
         'main-native-proof-linkage')
    return receipt(binding,state,artifact_sha,sha({'completion':digest(proof),'seal':digest(seal)}),
                   'COMPLETED' if status=='COMPLETED_VALIDATED' else 'PARTIAL',now)


def telegram_proof(binding,started,state,proof_raw,result_raw,now):
    status,values=fields(state);_,initial=fields(started);proof=json.loads(proof_raw);result=json.loads(result_raw)
    need(status=='COMPLETED_VALIDATED' and values.get('mode')=='telegram-channel'
         and values.get('artifact')==initial.get('artifact')==binding['artifact']
         and values.get('release_sha256')==binding['release_sha256'],'telegram-terminal-identity')
    need(proof.get('attemptId')==binding['attempt'] and proof.get('startedStateSha256')==digest(started)
         and proof.get('stateSha256')==digest(state) and proof.get('resultSha256')==digest(result_raw)
         and proof.get('releaseSha256')==binding['release_sha256'] and type(proof.get('completedAt')) is int
         and proof['completedAt']<=now,'telegram-native-proof-linkage')
    outcome={'complete':'COMPLETED','partial':'PARTIAL','deferred':'DEFERRED'}.get(result.get('status'))
    need(outcome is not None,'telegram-native-result-status')
    # The existing full native validate-terminal contract remains mandatory at
    # the shell lifecycle checkpoints; this only binds its exact retained bytes.
    return receipt(binding,state,digest(result_raw),digest(proof_raw),outcome,proof['completedAt'])


def receipt(binding,state,artifact_sha,proof_sha,status,completed):
    return {'version':1,'binding_sha256':sha(binding),'attempt':binding['attempt'],
            'started_sha256':binding['started_sha256'],'artifact':binding['artifact'],
            'artifact_sha256':artifact_sha,'state_sha256':digest(state),
            'native_proof_sha256':proof_sha,'status':status,'completed_at':completed}


def artifact_digest(path):
    """Hash only, streaming bounded bytes; no payload is copied into queue/logs."""
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    ident=lambda s:(s.st_dev,s.st_ino,s.st_mode,s.st_uid,s.st_nlink,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
    try:
        before=os.fstat(fd)
        need(stat.S_ISREG(before.st_mode) and before.st_nlink==1 and 0<before.st_size<=268435456,
             'artifact-custody-or-bound')
        h=hashlib.sha256();size=0
        while True:
            block=os.read(fd,1048576)
            if not block:break
            size+=len(block);need(size<=268435456,'artifact-size-bound');h.update(block)
        need(size==before.st_size and ident(before)==ident(os.fstat(fd))==ident(os.lstat(path)),
             'artifact-changed')
        return h.hexdigest()
    finally:os.close(fd)
