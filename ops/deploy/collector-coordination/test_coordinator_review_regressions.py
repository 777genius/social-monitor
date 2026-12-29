"""Admission budgets use fresh post-preparation time before claim and intent."""
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import coordinator
import budget
from budget import PHASE_SECONDS
from ledger import Ledger
from policy import Tick
from ledger_test_support import NOW, OWNER

HERE=Path(__file__).resolve().parent


class CoordinatorReviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='TEST-coordinator-review-',dir=HERE)
        self.queue=Ledger(Path(self.tmp.name),owner_uid=os.geteuid());self.now=NOW;self.elapsed_ns=0
        self.elapsed_patch=patch.object(budget,'elapsed_now_ns',side_effect=lambda:self.elapsed_ns)
        self.elapsed_patch.start()
        self.tick=Tick('1'*32,'hiaimediaen',NOW,NOW+7200,'b'*64)
        self.queue.enqueue(self.tick,NOW)

    def tearDown(self):self.elapsed_patch.stop();self.queue.close();self.tmp.cleanup()

    def owner(self,margin):
        return dict(OWNER,unit='social-monitor-telegram-channel.service',
                    deadline=NOW+PHASE_SECONDS['hiaimediaen']+margin)

    def delay(self,seconds,value=None):
        self.now+=seconds;self.elapsed_ns+=seconds*1000000000;return value

    def check_claim(self,margin):
        owner=self.owner(margin)
        with patch.object(coordinator.time,'time',side_effect=lambda:self.now), \
             patch.object(coordinator,'observe_dead',side_effect=lambda *_:self.delay(5)), \
             patch.object(coordinator,'release',side_effect=lambda *_:self.delay(5,'b'*64)), \
             patch.object(coordinator,'observe',side_effect=lambda *_,**__:self.delay(5,(owner,(owner['deadline']-NOW)*1000000000))), \
             patch.object(coordinator,'native_lock',side_effect=lambda:self.delay(4,True)):
            return coordinator.claim_ready(self.queue,'hiaimediaen',100)

    def test_slow_preparation_uses_up_phase_budget_and_defers_unclaimed_tick(self):
        self.assertIsNone(self.check_claim(0))
        row=self.queue.get(self.tick.identity)
        self.assertEqual((row['state'],row['reason']),('QUEUED','executor-deadline'))

    def test_sufficient_post_preparation_phase_budget_still_claims(self):
        self.assertIsNotNone(self.check_claim(30))
        self.assertEqual(self.queue.get(self.tick.identity)['state'],'CLAIMED')

    def check_intent(self,margin,actual_deadline=None):
        owner=self.owner(margin)
        row=self.queue.claim(owner,'hiaimediaen',NOW,lambda:True,1,'b'*64)
        actual=owner if actual_deadline is None else dict(owner,deadline=actual_deadline)
        with patch.object(coordinator.time,'time',side_effect=lambda:self.now), \
             patch.object(coordinator,'observe',side_effect=lambda *_,**__:self.delay(15,(actual,(actual['deadline']-NOW)*1000000000))), \
             patch.object(coordinator,'native_lock',side_effect=lambda:self.delay(5,True)):
            return coordinator.start_intent(self.queue,row,100)

    def test_time_consumed_after_claim_returns_to_queue_before_any_intent(self):
        self.assertFalse(self.check_intent(0))
        row=self.queue.get(self.tick.identity)
        self.assertEqual((row['state'],row['reason'],row['claim'],row['owner']),
                         ('QUEUED','executor-deadline',None,None))
        self.assertEqual(self.queue.db.execute("SELECT count(*) FROM events WHERE state='LAUNCH_INTENT'").fetchone()[0],0)

    def test_sufficient_full_phase_budget_records_durable_intent(self):
        self.assertTrue(self.check_intent(30))
        self.assertEqual(self.queue.get(self.tick.identity)['state'],'LAUNCH_INTENT')

    def test_fresh_actual_executor_deadline_can_be_shorter_than_retained_owner(self):
        self.assertFalse(self.check_intent(1000,NOW+PHASE_SECONDS['hiaimediaen']-1))
        self.assertEqual(self.queue.get(self.tick.identity)['state'],'QUEUED')

    def test_sqlite_writer_wait_cannot_reuse_pre_wait_intent_time(self):
        owner=self.owner(0)
        row=self.queue.claim(owner,'hiaimediaen',NOW,lambda:True,1,'b'*64)
        ready=threading.Event();begin=threading.Event();errors=[]
        def writer():
            try:
                other=Ledger(Path(self.tmp.name),owner_uid=os.geteuid())
                try:
                    with other.transaction():
                        ready.set()
                        if not begin.wait(2):raise AssertionError('intent did not begin')
                        self.now+=15;self.elapsed_ns+=15*1000000000
                finally:other.close()
            except BaseException as error:errors.append(type(error).__name__);ready.set()
        worker=threading.Thread(target=writer);worker.start();self.assertTrue(ready.wait(2))
        self.queue.db.set_trace_callback(lambda sql:begin.set() if sql=='BEGIN IMMEDIATE' else None)
        try:
            with patch.object(coordinator.time,'time',side_effect=lambda:self.now), \
                 patch.object(coordinator,'observe',return_value=(owner,(owner['deadline']-NOW)*1000000000)), \
                 patch.object(coordinator,'native_lock',return_value=True):
                self.assertFalse(coordinator.start_intent(self.queue,row,100))
        finally:
            begin.set();worker.join(2);self.queue.db.set_trace_callback(None)
        self.assertFalse(worker.is_alive());self.assertEqual(errors,[])
        self.assertEqual(self.queue.get(self.tick.identity)['state'],'QUEUED')
