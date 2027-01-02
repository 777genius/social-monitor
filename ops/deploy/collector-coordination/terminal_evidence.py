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



def main_reconciled_proof(binding, started, state, failed, proof, native_receipt,
                          artifact_sha, completed):
    """Bind an already native-validated reconciliation without inventing a slot seal.

    Caller must first complete the native prior-history validation under fd9 and
    recheck native role/container/watchdog closure before committing the receipt.
    ``completed`` is the retained failed state's mtime, not reconciliation time.
    """
    status, current = fields(state)
    prior_status, prior = fields(failed)
    start_status, initial = fields(started)
    need(native_receipt.endswith(b'\n') and native_receipt.count(b'\n') == 1,
         'main-reconciled-receipt-line')
    # Evidence fields repeat state/artifact hashes later in the native receipt.
    # Bind its fixed prefix; the native history guard validates the full line.
    parts = native_receipt.rstrip(b'\n').split(b' ')
    need(len(parts) >= 12, 'main-reconciled-receipt-shape')
    receipt_status, values = fields(b' '.join(parts[:11]) + b'\n')
    failed_sha = digest(failed)
    receipt_sha = digest(native_receipt)
    identity = ('mode', 'date', 'artifact', 'slot')
    need(start_status == 'STARTED' and initial.get('mode') == 'current-slot'
         and status == 'PARTIAL_RECONCILED' and prior_status == 'FAILED_POSSIBLE_WRITES'
         and all(isinstance(initial.get(key), str) and initial[key] != ''
                 and current.get(key) == prior.get(key) == initial[key] for key in identity)
         and current.get('artifact') == binding['artifact']
         and digest(started) == binding['started_sha256']
         and prior.get('collector_exit') == '1' and prior.get('exit') == '1'
         and initial.get('before') == prior.get('before')
         and all(re.fullmatch(r'[0-9]+,[0-9]+', current.get(key, ''))
                 and current[key] == prior.get(key) for key in ('before', 'after')),
         'main-reconciled-identity')
    need(current.get('failed_sha256') == failed_sha
         and current.get('artifact_sha256') == artifact_sha
         and current.get('receipt_sha256') == receipt_sha
         and proof == (f'sha256={digest(state)} failed_sha256={failed_sha} '
                       f'artifact_sha256={artifact_sha} receipt_sha256={receipt_sha}\n').encode(),
         'main-reconciled-proof-linkage')
    need(receipt_status == 'PARTIAL' and values.get('id') == binding['attempt']
         and values.get('state_sha256') == failed_sha
         and values.get('artifact_sha256') == artifact_sha
         and values.get('before') == current.get('before')
         and values.get('after') == current.get('after')
         and values.get('role_closed') == '1' and values.get('container_absent') == '1',
         'main-reconciled-receipt-linkage')
    return receipt(binding, state, artifact_sha,
                   sha({'reconciliation': digest(proof), 'receipt': receipt_sha,
                        'failed': failed_sha}), 'PARTIAL', completed)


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
