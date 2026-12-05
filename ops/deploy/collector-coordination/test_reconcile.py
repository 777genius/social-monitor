import unittest
import test_ledger as support
from policy import Refusal


class ReconcileTests(unittest.TestCase):
    setUp=support.QueueTests.setUp
    tearDown=support.QueueTests.tearDown
    tick=support.QueueTests.tick
    claimed=support.QueueTests.claimed
    running=support.QueueTests.running
    receipt=support.QueueTests.receipt

    def test_exact_retained_terminal_closes_unknown_without_requeue_or_new_attempt(self):
        tick,claim,binding=self.running();receipt=self.receipt(binding,'PARTIAL')
        self.queue.cancel(tick.identity,support.NOW+5)
        result=self.queue.reconcile_terminal(tick.identity,receipt,support.NOW+1000,
                                            lambda owner:owner==support.OWNER,lambda:True,lambda *_:True)
        row=self.queue.get(tick.identity)
        self.assertEqual((result,row['attempt'],row['claim']),('PARTIAL',support.ATTEMPT,claim['claim']))
        self.assertEqual(self.queue.db.execute('SELECT count(*) FROM tickets').fetchone()[0],1)

    def test_live_owner_false_closure_stale_proof_and_missing_lock_cannot_clear_unknown(self):
        tick,claim,binding=self.running();receipt=self.receipt(binding)
        self.queue.cancel(tick.identity,support.NOW+5)
        for dead,lock,verified in ((False,True,True),(True,False,True),(True,True,False)):
            with self.assertRaises(Refusal):
                self.queue.reconcile_terminal(tick.identity,receipt,support.NOW+6,
                    lambda _:dead,lambda:lock,lambda *_:verified)
            self.assertEqual(self.queue.get(tick.identity)['state'],'UNKNOWN')
        receipt['attempt']='different'
        with self.assertRaises(Refusal):
            self.queue.reconcile_terminal(tick.identity,receipt,support.NOW+6,lambda _:True,lambda:True,lambda *_:True)

    def test_legacy_unknown_without_exact_binding_cannot_be_closed_by_later_success(self):
        tick=self.tick();self.queue.legacy_unknown(tick,'f'*64,support.NOW+1)
        with self.assertRaises(Refusal):
            self.queue.reconcile_terminal(tick.identity,{},support.NOW+2,lambda _:True,lambda:True,lambda *_:True)
