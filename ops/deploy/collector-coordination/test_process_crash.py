"""Abrupt real child exits and SQLite recovery in owned scratch only."""
import fcntl
import multiprocessing
import os
from pathlib import Path
import tempfile
import unittest

from ledger import Ledger
from policy import Tick
from ledger_test_support import NOW, OWNER

HERE=Path(__file__).resolve().parent


def child(root,phase,lock_fd,lock_identity):
    def lock():
        actual=os.fstat(lock_fd);named=(Path(root)/'native-test.lock').lstat()
        if (actual.st_dev,actual.st_ino)!=(named.st_dev,named.st_ino) or lock_identity!=(actual.st_dev,actual.st_ino):
            return False
        fcntl.flock(lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB);return True
    queue=Ledger(root,owner_uid=os.geteuid())
    tick=Tick('1'*32,'main',NOW,NOW+3600,'b'*64);queue.enqueue(tick,NOW)
    owner=dict(OWNER,pid=os.getpid())
    if phase=='uncommitted':
        original=queue._event
        def crash(ticket,state,at,evidence):
            original(ticket,state,at,evidence)
            if state=='CLAIMED':os._exit(91)
        queue._event=crash
    claim=queue.claim(owner,'main',NOW+1,lock,1,'b'*64)
    if phase=='intent':queue.launch_intent(tick.identity,claim['claim'],owner,NOW+2,lock)
    os._exit(92)


class ProcessCrashTests(unittest.TestCase):
    def test_abrupt_crash_before_commit_after_claim_and_after_intent(self):
        for phase in ('uncommitted','claimed','intent'):
            with self.subTest(phase=phase),tempfile.TemporaryDirectory(prefix='TEST-crash-',dir=HERE) as root:
                path=Path(root)/'native-test.lock'
                fd=os.open(path,os.O_RDWR|os.O_CREAT|os.O_EXCL,0o600)
                try:
                    fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB);s=os.fstat(fd)
                    context=multiprocessing.get_context('fork')
                    process=context.Process(target=child,args=(root,phase,fd,(s.st_dev,s.st_ino)))
                    process.start();process.join(10)
                    self.assertEqual(process.exitcode,91 if phase=='uncommitted' else 92)
                    queue=Ledger(root,owner_uid=os.geteuid())
                    try:
                        row=dict(queue.db.execute('SELECT * FROM tickets').fetchone())
                        if phase=='uncommitted':self.assertEqual(row['state'],'QUEUED')
                        else:
                            recovered=queue.recover_owner(row['id'],NOW+3,
                                lambda owner:owner['pid']==process.pid and process.exitcode==92,lambda:True)
                            self.assertEqual(recovered,'UNKNOWN' if phase=='intent' else 'QUEUED')
                    finally:queue.close()
                finally:os.close(fd)
