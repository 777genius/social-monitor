"""Additional pre-OPEN guard; it cannot open a role or replace native admission."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat

from budget import verify_open_deadline
from policy import canonical, need

QUEUE = Path('/var/lib/platform/social-monitor/collection/coordination/collector-queue.sqlite')


def read_ticket(path, ticket, owner_uid=0):
    """Readonly connection, no schema initialization, implicit creation or replay."""
    path=Path(path)
    for parent in path.parents:
        info=parent.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid in (0,owner_uid)
             and not info.st_mode&0o022,'queue-directory-custody')
    before=path.lstat()
    need(stat.S_ISREG(before.st_mode) and before.st_uid==owner_uid and before.st_nlink==1
         and stat.S_IMODE(before.st_mode)==0o600,'queue-file-custody')
    identity=lambda s:(s.st_dev,s.st_ino,s.st_mode,s.st_uid,s.st_nlink)
    db=sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=2,isolation_level=None)
    try:
        db.execute('PRAGMA query_only=ON');db.execute('PRAGMA trusted_schema=OFF')
        need(db.execute('PRAGMA user_version').fetchone()[0]==1,'queue-schema-version')
        need(db.execute('PRAGMA journal_mode').fetchone()[0]=='delete','queue-journal-mode')
        db.row_factory=sqlite3.Row
        row=db.execute('SELECT * FROM tickets WHERE id=?',(ticket,)).fetchone()
        need(row is not None,'open-ticket-not-found')
        need(identity(before)==identity(path.lstat()),'queue-file-replaced')
        return dict(row)
    finally:db.close()


def verify(binding,row,started,attempt,until,owner,now):
    """Pure exact linkage, including credential and actual executor deadlines."""
    need(row['state']=='RUNNING' and row['id']==binding['ticket']
         and row['binding']==canonical(binding) and row['attempt']==attempt==binding['attempt']
         and row['claim']==binding['claim'],'native-open-queue-binding')
    retained=json.loads(row['owner'])
    # Re-observation computes a conservatively rounded deadline each time. It
    # may shrink, but a later wall-clock observation must never extend admission.
    need(all(owner[k]==retained[k] for k in ('boot_id','pid','start_ticks','invocation','unit'))
         and binding['executor']==retained,'native-open-executor-binding')
    need(row['invocation']==binding['invocation'] and row['source']==binding['source']
         and row['release']==binding['release_sha256'],'native-open-trigger-source-binding')
    need(hashlib.sha256(started).hexdigest()==binding['started_sha256'],'native-open-started-binding')
    from terminal_evidence import fields
    status,values=fields(started)
    need(status=='STARTED' and values.get('artifact')==binding['artifact']
         and values.get('credential_deadline')==until,'native-open-state-fields-binding')
    credential=int(dt.datetime.strptime(until,'%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=dt.timezone.utc).timestamp())
    verify_open_deadline(binding['source'],credential,min(owner['deadline'],retained['deadline']),row['deadline'],now)
    return True


def open_claim(runtime,path,raw,attempt,until):
    """Both original native OPEN checkpoints call this, with original guards intact."""
    if not (raw.startswith(b'STARTED mode=current-slot ') or raw.startswith(b'STARTED mode=telegram-channel ')):
        return
    from executor import observe
    runtime.lock()
    sidecar=QUEUE.parent/'attempts'/attempt
    binding=json.loads(runtime.c.public(sidecar/'coordination-binding.json'))
    started=runtime.c.public(sidecar/'coordination-started-state')
    need(started==raw,'native-open-started-state-changed')
    import time
    owner=observe(os.getpid())
    verify(binding,read_ticket(QUEUE,binding['ticket']),started,attempt,until,owner,int(time.time()))
    need(runtime.c.public(sidecar/'coordination-binding.json')==(canonical(binding)+'\n').encode()
         and runtime.c.public(sidecar/'coordination-started-state')==started,'native-open-sidecar-changed')
    runtime.lock()
