import hashlib
import json
from pathlib import Path
import unittest

from native_guard import read_ticket, verify
from policy import canonical, Refusal
import test_ledger as support


class NativeGuardTests(unittest.TestCase):
    setUp=support.QueueTests.setUp
    tearDown=support.QueueTests.tearDown
    tick=support.QueueTests.tick
    claimed=support.QueueTests.claimed

    def fixture(self):
        now=support.NOW;tick,claim=self.claimed()
        self.queue.launch_intent(tick.identity,claim['claim'],support.OWNER,now+2,support.NATIVE)
        started=('STARTED mode=current-slot date=2026-12-05 artifact=collection-20261205-04-'+
                 support.ATTEMPT.split('-',1)[1]+' credential_deadline=2026-12-05T04:10:00Z\n').encode()
        bound=self.queue.bind_attempt(tick.identity,claim['claim'],support.OWNER,support.ATTEMPT,
             hashlib.sha256(started).hexdigest(),'collection-20261205-04-'+support.ATTEMPT.split('-',1)[1],
             now+3,support.NATIVE)
        row=read_ticket(self.queue.path,tick.identity,owner_uid=self.queue.owner_uid)
        return bound,row,started

    def test_readonly_native_guard_accepts_exact_existing_claim(self):
        bound,row,started=self.fixture()
        self.assertTrue(verify(bound,row,started,support.ATTEMPT,'2026-12-05T04:10:00Z',
                               support.OWNER,support.NOW+5))
        self.assertEqual(self.queue.get(bound['ticket'])['state'],'RUNNING')

    def test_trigger_executor_started_and_credential_changes_refuse(self):
        bound,row,started=self.fixture()
        for alter in (lambda b,r,s,o:(b,dict(r,invocation='f'*32),s,o),
                      lambda b,r,s,o:(b,r,s+b'changed',o),
                      lambda b,r,s,o:(b,r,s,dict(o,invocation='f'*32)),
                      lambda b,r,s,o:(b,dict(r,state='UNKNOWN'),s,o)):
            b,r,s,o=alter(bound,row,started,support.OWNER)
            with self.assertRaises(Refusal):verify(b,r,s,support.ATTEMPT,'2026-12-05T04:10:00Z',o,support.NOW+5)
        with self.assertRaises(Refusal):
            verify(bound,row,started,support.ATTEMPT,'2026-12-05T04:20:00Z',support.OWNER,support.NOW+5)

    def test_missing_database_is_not_created_by_native_guard(self):
        missing=self.root/'never-created.sqlite'
        with self.assertRaises(FileNotFoundError):read_ticket(missing,'0'*64,self.queue.owner_uid)
        self.assertFalse(missing.exists())
