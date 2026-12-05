"""Real SQLite concurrency, exact-row CAS and abrupt-crash regressions."""
import json
import multiprocessing
import os
import threading
import unittest

from ledger import Ledger
from policy import Refusal, Tick
from ledger_test_support import LedgerFixture, NOW, OWNER


def crash_legacy(root):
    queue=Ledger(root,owner_uid=os.geteuid())
    original_event=queue._event
    def crash_on_unknown(ticket,state,at,evidence):
        if state=='UNKNOWN':os._exit(93)
        original_event(ticket,state,at,evidence)
    queue._event=crash_on_unknown
    queue.legacy_unknown(Tick('1'*32,'main',NOW,NOW+900,'b'*64),'f'*64,NOW+1)


class LedgerReviewTests(LedgerFixture,unittest.TestCase):
    def concurrent_enqueue(self,reconcile):
        tick,row,binding=self.running();receipt=self.receipt(binding)
        if reconcile:self.queue.cancel(tick.identity,NOW+5)
        ready=threading.Event();entered=threading.Event();done=threading.Event();errors=[]
        other=Tick('2'*32,'hiaimediaen',NOW,NOW+900,'b'*64)
        def producer():
            try:
                queue=Ledger(self.root,owner_uid=os.geteuid())
                try:
                    queue.db.execute('PRAGMA busy_timeout=50');ready.set()
                    if not entered.wait(2):raise AssertionError('native observation not entered')
                    queue.enqueue(other,NOW+5)
                finally:queue.close()
            except BaseException as error:errors.append(type(error).__name__)
            finally:ready.set();done.set()
        worker=threading.Thread(target=producer);worker.start()
        self.assertTrue(ready.wait(2));calls=[]
        def verify(*_):
            calls.append(1);self.assertFalse(self.queue.db.in_transaction)
            entered.set();self.assertTrue(done.wait(2));return not errors
        try:
            if reconcile:
                result=self.queue.reconcile_terminal(tick.identity,receipt,NOW+6,lambda _:True,lambda:True,verify)
            else:result=self.queue.finish(tick.identity,row['claim'],receipt,NOW+6,verify)
        finally:entered.set();worker.join(2)
        self.assertFalse(worker.is_alive());self.assertEqual(errors,[])
        self.assertEqual((result,len(calls)),('COMPLETED',2))
        self.assertEqual(self.queue.get(other.identity)['state'],'QUEUED')

    def test_finish_native_wait_allows_concurrent_enqueue(self):self.concurrent_enqueue(False)

    def test_reconcile_native_wait_allows_concurrent_enqueue(self):self.concurrent_enqueue(True)

    def test_changed_row_is_not_overwritten_after_native_observations(self):
        tick,row,binding=self.running();receipt=self.receipt(binding)
        other=Ledger(self.root,owner_uid=os.geteuid());calls=[]
        def verify(*_):
            calls.append(1)
            if len(calls)==2:other.cancel(tick.identity,NOW+5)
            return True
        try:
            with self.assertRaisesRegex(Refusal,'terminal-retained-row-changed'):
                self.queue.finish(tick.identity,row['claim'],receipt,NOW+6,verify)
            self.assertEqual(self.queue.get(tick.identity)['reason'],'cancelled')
            def changed_again(*_):
                if not calls:other.legacy_unknown(tick,'f'*64,NOW+6)
                calls.append(1);return True
            calls.clear()
            with self.assertRaisesRegex(Refusal,'reconcile-retained-row-changed'):
                self.queue.reconcile_terminal(tick.identity,receipt,NOW+7,lambda _:True,lambda:True,changed_again)
            self.assertEqual(self.queue.get(tick.identity)['reason'],'legacy-unknown-no-replay')
        finally:other.close()

    def test_abrupt_legacy_import_cannot_leave_claimable_queued_ticket(self):
        self.queue.close();context=multiprocessing.get_context('fork')
        worker=context.Process(target=crash_legacy,args=(self.root,));worker.start();worker.join(3)
        self.assertEqual(worker.exitcode,93)
        self.queue=Ledger(self.root,owner_uid=os.geteuid())
        self.assertEqual(self.queue.db.execute('SELECT count(*) FROM tickets').fetchone()[0],0)
        tick=Tick('1'*32,'main',NOW,NOW+900,'b'*64)
        self.queue.legacy_unknown(tick,'f'*64,NOW+1)
        self.assertEqual(self.queue.get(tick.identity)['state'],'UNKNOWN')
        self.assertIsNone(self.queue.claim(OWNER,'main',NOW+2,lambda:True,1,'b'*64))

    def test_ticket_deadline_endpoint_is_consistent_and_owner_endpoint_strict(self):
        tick,row,binding=self.running();receipt=self.receipt(binding);receipt['completed_at']=tick.deadline
        self.assertEqual(self.queue.finish(tick.identity,row['claim'],receipt,tick.deadline,lambda *_:True),'COMPLETED')
        # Restore only a crash-pending row in this disposable regression fixture.
        self.queue.db.execute("UPDATE tickets SET state='RUNNING',receipt=NULL WHERE id=?",(tick.identity,))
        self.assertEqual(self.queue.reconcile_terminal(tick.identity,receipt,tick.deadline+1,
                         lambda _:True,lambda:True,lambda *_:True),'COMPLETED')
        self.queue.db.execute("UPDATE tickets SET state='RUNNING',owner=? WHERE id=?",
                              (json.dumps(dict(OWNER,deadline=tick.deadline)),tick.identity))
        self.assertEqual(self.queue.finish(tick.identity,row['claim'],receipt,tick.deadline,lambda *_:True),'UNKNOWN')
        with self.assertRaises(Refusal):
            self.queue.reconcile_terminal(tick.identity,receipt,tick.deadline+1,lambda _:True,lambda:True,lambda *_:True)

    def test_retryable_deferral_remains_queued_and_can_be_cancelled_without_effects(self):
        tick=self.tick();self.queue.defer(tick.identity,NOW+1,'native-busy')
        self.assertEqual(self.queue.get(tick.identity)['state'],'QUEUED')
        self.queue.cancel(tick.identity,NOW+2)
        self.assertEqual(self.queue.get(tick.identity)['state'],'NO_EFFECTS')

    def test_native_provider_deferred_is_terminal_and_cannot_be_cancelled(self):
        tick,row,binding=self.running();receipt=self.receipt(binding,'DEFERRED')
        self.assertEqual(self.queue.finish(tick.identity,row['claim'],receipt,NOW+5,lambda *_:True),'DEFERRED')
        with self.assertRaises(Refusal):self.queue.cancel(tick.identity,NOW+6)

    def test_second_native_observation_can_refuse_completion(self):
        tick,row,binding=self.running();receipt=self.receipt(binding);passes=iter((True,False))
        self.assertEqual(self.queue.finish(tick.identity,row['claim'],receipt,NOW+5,lambda *_:next(passes)),'UNKNOWN')
        passes=iter((True,False))
        with self.assertRaises(Refusal):
            self.queue.reconcile_terminal(tick.identity,receipt,NOW+6,lambda _:True,lambda:True,lambda *_:next(passes))

    def test_get_already_refuses_unknown_ticket_deterministically(self):
        with self.assertRaisesRegex(Refusal,'ticket-not-found'):self.queue.get('0'*64)
