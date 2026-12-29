"""Independent wall/BOOT clocks and real SQLite writer-wait admission races."""
import inspect
import os
import threading
import unittest
from unittest.mock import patch

import budget
import coordinator
from budget import ElapsedBudget, PHASE_SECONDS
from ledger import Ledger
from ledger_test_support import LedgerFixture, NOW, OWNER, ATTEMPT
from policy import Refusal, Tick


class AdmissionRound2Tests(LedgerFixture,unittest.TestCase):
    def setUp(self):
        super().setUp();self.wall=NOW;self.boot_ns=0
        self.clock_patch=patch.object(budget,'elapsed_now_ns',side_effect=lambda:self.boot_ns)
        self.wall_patch=patch.object(coordinator.time,'time',side_effect=lambda:self.wall)
        self.clock_patch.start();self.wall_patch.start()

    def tearDown(self):self.wall_patch.stop();self.clock_patch.stop();super().tearDown()

    def observed(self,owner,bound):
        return lambda *_,**kw:(owner,bound) if kw.get('with_elapsed_bound') else owner

    def lock_with_backward_step(self):
        self.boot_ns+=5*1000000000;self.wall-=5;return True

    def hia(self):
        tick=Tick('1'*32,'hiaimediaen',NOW,NOW+7200,'b'*64);self.queue.enqueue(tick,NOW)
        owner=dict(OWNER,unit='social-monitor-telegram-channel.service',
                   deadline=NOW+PHASE_SECONDS['hiaimediaen']+5)
        return tick,owner

    def test_backward_wall_step_cannot_refill_claim_phase(self):
        tick,owner=self.hia();bound=(owner['deadline']-NOW)*1000000000
        with patch.object(coordinator,'observe_dead'),patch.object(coordinator,'release',return_value='b'*64), \
             patch.object(coordinator,'observe',side_effect=self.observed(owner,bound)), \
             patch.object(coordinator,'native_lock',side_effect=self.lock_with_backward_step):
            self.assertIsNone(coordinator.claim_ready(self.queue,'hiaimediaen',100))
        self.assertEqual((self.queue.get(tick.identity)['state'],self.queue.get(tick.identity)['reason']),
                         ('QUEUED','executor-deadline'))

    def test_backward_wall_step_cannot_refill_intent_phase(self):
        tick,owner=self.hia()
        row=self.queue.claim(owner,'hiaimediaen',NOW,lambda:True,1,'b'*64)
        bound=(owner['deadline']-NOW)*1000000000
        with patch.object(coordinator,'observe',side_effect=self.observed(owner,bound)), \
             patch.object(coordinator,'native_lock',side_effect=self.lock_with_backward_step):
            self.assertFalse(coordinator.start_intent(self.queue,row,100))
        self.assertEqual(self.queue.get(tick.identity)['state'],'QUEUED')
        self.assertEqual(self.queue.db.execute("SELECT count(*) FROM events WHERE state='LAUNCH_INTENT'").fetchone()[0],0)

    def bind_after_writer_wait(self,*,wall_at,wall_delta,boot_delta,ticket_deadline,expected):
        tick=Tick('1'*32,'main',NOW,ticket_deadline,'b'*64);self.queue.enqueue(tick,NOW)
        row=self.queue.claim(OWNER,'main',NOW+1,lambda:True,1,'b'*64)
        self.queue.launch_intent(tick.identity,row['claim'],OWNER,NOW+2,lambda:True)
        self.wall=wall_at
        elapsed=ElapsedBudget((OWNER['deadline']-wall_at)*1000000000)
        ready=threading.Event();begin=threading.Event();errors=[]
        def writer():
            try:
                other=Ledger(self.root,owner_uid=os.geteuid())
                try:
                    with other.transaction():
                        ready.set()
                        if not begin.wait(2):raise AssertionError('binding did not begin')
                        self.wall+=wall_delta;self.boot_ns+=boot_delta*1000000000
                finally:other.close()
            except BaseException as error:errors.append(type(error).__name__);ready.set()
        worker=threading.Thread(target=writer);worker.start();self.assertTrue(ready.wait(2))
        self.queue.db.set_trace_callback(lambda sql:begin.set() if sql=='BEGIN IMMEDIATE' else None)
        args=(tick.identity,row['claim'],OWNER,ATTEMPT,'c'*64,
              'collection-20261205-04-'+ATTEMPT.split('-',1)[1],self.wall,lambda:True)
        # This test driver can also execute the retained pre-fix method: its
        # original signature lacked fresh-clock arguments. No production fallback.
        extra={'clock':lambda:self.wall,'admission_deadline':OWNER['deadline'],'elapsed_budget':elapsed}
        if 'clock' not in inspect.signature(self.queue.bind_attempt).parameters:extra={}
        try:
            if expected:
                bound=self.queue.bind_attempt(*args,**extra)
                self.assertEqual(bound['executor'],OWNER)
            else:
                with self.assertRaises(Refusal):self.queue.bind_attempt(*args,**extra)
        finally:begin.set();worker.join(2);self.queue.db.set_trace_callback(None)
        self.assertFalse(worker.is_alive());self.assertEqual(errors,[])
        self.assertEqual(self.queue.get(tick.identity)['state'],'RUNNING' if expected else 'LAUNCH_INTENT')

    def test_bind_refuses_utc_deadline_crossed_during_writer_wait(self):
        self.bind_after_writer_wait(wall_at=NOW+899,wall_delta=2,boot_delta=2,
                                    ticket_deadline=NOW+900,expected=False)

    def test_bind_refuses_elapsed_expiry_even_when_wall_clock_steps_back(self):
        self.bind_after_writer_wait(wall_at=NOW+3599,wall_delta=-2,boot_delta=2,
                                    ticket_deadline=NOW+7200,expected=False)

    def test_bind_with_remaining_time_preserves_exact_owner_wire(self):
        self.bind_after_writer_wait(wall_at=NOW+100,wall_delta=1,boot_delta=1,
                                    ticket_deadline=NOW+900,expected=True)

    def test_elapsed_bound_exact_endpoint_is_expired_even_for_zero_phase(self):
        self.boot_ns=1000000000
        self.assertFalse(ElapsedBudget(self.boot_ns).fits(0))
        self.assertTrue(ElapsedBudget(self.boot_ns+1).fits(0))
