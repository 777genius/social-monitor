"""Finite scheduler CLI called by the existing native shell; never runs collection."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

sys.path.insert(0,str(Path(__file__).resolve().parent))
from binding import ATTEMPT
from closure import verified as native_closed
from budget import ElapsedBudget, PHASE_SECONDS
from executor import exact_owner_dead, observe
from ledger import Ledger
from policy import SOURCES, Refusal, Tick, canonical, need
from records import Record
from terminal_evidence import artifact_digest, main_proof, main_reconciled_proof, telegram_proof

STATE=Path('/var/lib/platform/social-monitor/collection')
LIB=Path('/usr/local/lib/social-monitor/collector-coordination')
FENCE='/usr/local/sbin/social-monitor-posts-generation-fence'
ROUTER=Path('/usr/local/sbin/social-monitor-posts-once')
DIAGNOSTIC_STAGE='arguments'
DIAGNOSTIC_STAGES=frozenset(('arguments','context','executor','ledger','release',
    'enqueue','enqueue-extra','defer','observe','reconcile','claim','intent','bind','finish'))
# Only reviewed literal refusal codes may cross the CLI's privacy boundary.
DIAGNOSTIC_CODES=frozenset('''fixed-root-coordinator queue-machine enqueue-executor-source
source-release-custody source-release-changed invocation-shape source-not-scheduled
tick-deadline main-tick-crosses-native-slot release-binding tick-not-due
owner-shape owner-process-shape owner-identity-shape executor-unit-deadline
queue-directory-private queue-directory-custody queue-file-custody queue-file-replaced queue-schema-version
executor-root-caller executor-unit executor-process-stat executor-process-owner executor-cgroup
executor-manager-shape executor-manager-observation executor-invocation executor-active
executor-service-leader executor-service-cgroup executor-original-entrypoint executor-process-lineage
executor-main-budget executor-telegram-budget executor-start-binding executor-not-service-descendant
executor-caller-not-ancestor executor-clock-observation executor-duration-observation
executor-native-router-required executor-native-router-changed executor-router-source-replaced
executor-timeout-argv-bound executor-native-timeout-contract executor-native-timeout-required
executor-native-timeout-changed executor-process-changed executor-manager-changed
executor-elapsed-bound executor-elapsed-phase'''.split())
DIAGNOSTIC_CLASSES={kind:kind.__name__ for kind in (FileNotFoundError,PermissionError,
    OSError,TimeoutError,ValueError,TypeError,KeyError,IndexError,AttributeError,RuntimeError,
    UnicodeError,UnicodeDecodeError,sqlite3.OperationalError,sqlite3.DatabaseError,
    sqlite3.IntegrityError,subprocess.TimeoutExpired)}


def native_lock():
    result=subprocess.run([FENCE,'check-lock'],capture_output=True,timeout=5,pass_fds=(9,),
                          env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C'})
    return result.returncode==0


def release(source):
    if source=='main':path=ROUTER
    else:
        name='release.json' if source=='hiaimediaen' else 'release-'+source+'.json'
        path=Path('/var/lib/platform/social-monitor/telegram-channel')/name
    # Root-private/protected source custody is established by the native source
    # profile before claim. Enqueue is scheduler metadata only, not admission.
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    try:
        import stat
        before=os.fstat(fd)
        need(stat.S_ISREG(before.st_mode) and before.st_uid==0 and before.st_nlink==1
             and not before.st_mode&0o022 and 0<before.st_size<=131072,'source-release-custody')
        raw=os.read(fd,131073)
        ident=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
        need(len(raw)==before.st_size and ident(before)==ident(os.fstat(fd))==ident(path.lstat()),
             'source-release-changed')
        return hashlib.sha256(raw).hexdigest()
    finally:os.close(fd)


def current_owner(row,caller,*,with_deadline=False,with_elapsed_bound=False):
    retained=json.loads(row['owner'])
    if with_elapsed_bound:actual,elapsed=observe(caller,with_elapsed_bound=True)
    else:actual=observe(caller)
    deadline=min(retained['deadline'],actual['deadline'])
    need(all(retained[k]==actual[k] for k in ('boot_id','pid','start_ticks','invocation','unit'))
         and int(time.time())<deadline,'queue-owner-not-current')
    if with_elapsed_bound:return retained,deadline,ElapsedBudget(elapsed)
    return (retained,deadline) if with_deadline else retained


def enqueue(queue,source,owner,now):
    global DIAGNOSTIC_STAGE
    DIAGNOSTIC_STAGE='release'
    fingerprint=release(source)
    DIAGNOSTIC_STAGE='enqueue'
    existing=queue.db.execute('SELECT * FROM tickets WHERE invocation=? AND source=?',
                              (owner['invocation'],source)).fetchone()
    if existing:
        tick=Tick(owner['invocation'],source,existing['scheduled'],existing['deadline'],fingerprint)
    else:
        end=(now//14400+1)*14400 if source=='main' else now+21600
        tick=Tick(owner['invocation'],source,now,end,fingerprint)
    return queue.enqueue(tick,now)


def terminal_receipt(record,sidecar,binding,now):
    started=sidecar.read('coordination-started-state');state=record.read('state')
    # The record reader intentionally allows only this closed set of native
    # metadata files; native result bytes are used locally and never logged.
    if binding['source']=='main':
        from terminal_evidence import fields
        _,values=fields(started)
        artifact=Path('/srv/platform/projects/social-monitor/volumes/collection-artifacts')/binding['artifact']
        artifact=artifact/('reader-summary-clean-real-day-collection.'+values['date']+'.v1.json')
        status,_ = fields(state)
        if status == 'PARTIAL_RECONCILED':
            # Called only after the native prior-history guard validates this exact
            # receipt, artifact, backup and role under the inherited lock. Unlike
            # a successful slot, this path retains a fired watchdog as evidence.
            need(not any(os.path.lexists(record.path/name) for name in (
                'state.next','reconciliation.receipt.next','reconciliation-proof.next')),
                'main-reconciled-pending')
            failed,completed=record.read('failed-state',with_mtime=True)
            need(completed<=now,'main-reconciled-time-future')
            return main_reconciled_proof(binding,started,state,failed,
                record.read('reconciliation-proof'),record.read('reconciliation.receipt'),
                artifact_digest(artifact),completed)
        need(not any(os.path.lexists(record.path/name) for name in ('slot-seal.pending','slot-seal.next',
             'completion-proof.next','state.next','watchdog-fired')),'main-terminal-pending')
        seal,completed=record.read('slot-seal',with_mtime=True)
        need(completed<=now,'main-seal-time-future')
        return main_proof(binding,started,state,record.read('completion-proof'),seal,
                          artifact_digest(artifact),completed)
    need(not any(os.path.lexists(record.path/name) for name in ('terminal-proof.next','state.next',
         'watchdog-fired')),'telegram-terminal-pending')
    return telegram_proof(binding,started,state,record.read('terminal-proof'),record.read('result.json'),now)


def observe_dead(queue,now):
    abandoned=queue.db.execute("SELECT id,owner FROM tickets WHERE state IN ('CLAIMED','LAUNCH_INTENT','RUNNING')").fetchall()
    need(len(abandoned)<=32,'owner-observation-bound')
    for previous in abandoned:
        if previous['owner'] is not None and exact_owner_dead(json.loads(previous['owner'])):
            queue.recover_owner(previous['id'],now,exact_owner_dead,native_lock)


def claim_ready(queue,source,caller):
    observe_dead(queue,int(time.time()))
    fingerprint=release(source)
    owner,elapsed=observe(caller,with_elapsed_bound=True)
    return queue.claim(owner,source,int(time.time()),native_lock,PHASE_SECONDS[source],fingerprint,
                       clock=lambda:int(time.time()),elapsed_budget=ElapsedBudget(elapsed))


def start_intent(queue,row,caller):
    retained,deadline,elapsed=current_owner(row,caller,with_elapsed_bound=True)
    return queue.launch_intent(row['id'],row['claim'],retained,int(time.time()),native_lock,
                               required_seconds=PHASE_SECONDS[row['source']],
                               admission_deadline=deadline,clock=lambda:int(time.time()),elapsed_budget=elapsed)


def bind_ready(queue,row,caller,attempt,started_sha256,artifact):
    retained,deadline,elapsed=current_owner(row,caller,with_elapsed_bound=True)
    return queue.bind_attempt(row['id'],row['claim'],retained,attempt,started_sha256,artifact,
                              int(time.time()),native_lock,clock=lambda:int(time.time()),
                              admission_deadline=deadline,elapsed_budget=elapsed)


def main():
    global DIAGNOSTIC_STAGE
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=('enqueue','enqueue-extra','defer','observe','reconcile','claim','intent','bind','finish'))
    parser.add_argument('--caller-pid',required=True,type=int)
    parser.add_argument('--source',choices=SOURCES)
    parser.add_argument('--ticket');parser.add_argument('--attempt');parser.add_argument('--started-sha256')
    parser.add_argument('--artifact')
    parser.add_argument('--reason',choices=('native-busy','native-unknown','main-window'))
    args=parser.parse_args()
    DIAGNOSTIC_STAGE='context'
    need(os.geteuid()==0 and Path(__file__).resolve()==LIB/'coordinator.py','fixed-root-coordinator')
    need(Path('/etc/machine-id').read_text().strip()=='b28fc7b17042414386eb9b114046e50c','queue-machine')
    DIAGNOSTIC_STAGE='executor'
    owner=observe(args.caller_pid,require_router=args.action not in ('enqueue-extra','defer'));now=int(time.time())
    root=STATE/'coordination'
    DIAGNOSTIC_STAGE='ledger'
    queue=Ledger(root)
    try:
        DIAGNOSTIC_STAGE=args.action
        if args.action in ('enqueue','enqueue-extra'):
            sources=('machinelearningresearchnews','tldrtech') if args.action=='enqueue-extra' else (args.source,)
            for source in sources:
                allowed={'social-monitor-posts-auto-current.service':('main',),
                         'social-monitor-telegram-channel.service':('hiaimediaen',),
                         'social-monitor-telegram-extra.service':('machinelearningresearchnews','tldrtech')}
                need(source in allowed[owner['unit']],'enqueue-executor-source')
                row=enqueue(queue,source,owner,now)
            print(row['id']);return 0
        if args.action=='defer':
            need(args.source is not None and args.reason is not None,'deferral-source-reason')
            row=queue.db.execute('SELECT * FROM tickets WHERE invocation=? AND source=?',
                                 (owner['invocation'],args.source)).fetchone()
            need(row is not None,'deferral-trigger-not-found')
            queue.defer(row['id'],now,args.reason);return 0
        need(native_lock(),'native-lock-not-verified')
        if args.action=='observe':observe_dead(queue,now);return 0
        if args.action=='reconcile':
            candidates=queue.db.execute("SELECT * FROM tickets WHERE state IN ('RUNNING','UNKNOWN') AND binding IS NOT NULL LIMIT 33").fetchall()
            need(len(candidates)<=32,'reconciliation-observation-bound')
            for item in candidates:
                row=dict(item)
                if row['owner'] is None or not exact_owner_dead(json.loads(row['owner'])):continue
                binding=json.loads(row['binding'])
                native=Record(STATE/'posts-once'/binding['attempt'])
                sidecar=Record(root/'attempts'/binding['attempt'])
                try:
                    need(sidecar.read_binding()==binding,'reconcile-sidecar-binding')
                    proof=terminal_receipt(native,sidecar,binding,now)
                    def verified(bound,receipt):
                        return native_lock() and native_closed(bound) and sidecar.read_binding()==bound \
                            and terminal_receipt(native,sidecar,bound,now)==receipt
                    queue.reconcile_terminal(row['id'],proof,now,exact_owner_dead,native_lock,verified)
                finally:sidecar.close();native.close()
            return 0
        if args.action=='claim':
            need(args.source is not None,'queue-source-required')
            # Only CLAIMED can become queued again. Anything after durable
            # intent becomes UNKNOWN and remains blocked, with no effect replay.
            row=claim_ready(queue,args.source,args.caller_pid)
            if row is None:return 75
            print(row['id']);return 0
        need(args.ticket is not None,'queue-ticket-required')
        row=queue.get(args.ticket)
        if args.action=='intent':return 0 if start_intent(queue,row,args.caller_pid) else 75
        retained=current_owner(row,args.caller_pid)
        import re
        need(type(args.attempt) is str and re.fullmatch(ATTEMPT,args.attempt),'attempt-shape')
        record=Record(STATE/'posts-once'/args.attempt)
        sidecar_path=root/'attempts'/args.attempt
        if args.action=='bind':
            sidecar_path.mkdir(mode=0o700)
            parent=os.open(root/'attempts',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
            try:os.fsync(parent)
            finally:os.close(parent)
        sidecar=Record(sidecar_path)
        try:
            if args.action=='bind':
                sidecar.freeze_started(row['source'],args.started_sha256,record)
                bound=bind_ready(queue,row,args.caller_pid,args.attempt,args.started_sha256,args.artifact)
                sidecar.write_binding(bound);return 0
            bound=sidecar.read_binding()
            try:proof=terminal_receipt(record,sidecar,bound,now)
            except Exception:proof=None
            def verified(binding,receipt):
                return native_lock() and native_closed(binding) and sidecar.read_binding()==binding \
                    and terminal_receipt(record,sidecar,binding,now)==receipt
            result=queue.finish(row['id'],row['claim'],proof,now,verified)
            return 0 if result!='UNKNOWN' else 75
        finally:sidecar.close();record.close()
    finally:queue.close()


def cli():
    global DIAGNOSTIC_STAGE
    DIAGNOSTIC_STAGE='arguments'
    try:return main()
    except Exception as error:
        # Never stringify errors: bodies, subprocess stderr and arguments can be private.
        known=type(error) is Refusal and len(error.args)==1 and type(error.args[0]) is str
        code=error.args[0] if known and error.args[0] in DIAGNOSTIC_CODES else 'unclassified'
        kind='Refusal' if type(error) is Refusal else DIAGNOSTIC_CLASSES.get(type(error),'UnknownError')
        stage=DIAGNOSTIC_STAGE if DIAGNOSTIC_STAGE in DIAGNOSTIC_STAGES else 'unknown'
        print('COLLECTOR_COORDINATION_REFUSED '+canonical({'stage':stage,'code':code,'class':kind}),file=sys.stderr)
        return 75


if __name__=='__main__':sys.exit(cli())
