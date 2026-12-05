"""Real scratch SQLite/process tests; no native/provider/database authority."""
import datetime as dt
import multiprocessing
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest

from binding import attempt_binding
from ledger import Ledger
from policy import Refusal, Tick, sha

HERE = Path(__file__).resolve().parent
NOW = int(dt.datetime(2026,12,5,4,tzinfo=dt.timezone.utc).timestamp())
OWNER = {'boot_id':'11111111-1111-4111-8111-111111111111','pid':100,'start_ticks':'20','invocation':'a'*32,'unit':'social-monitor-posts-auto-current.service','deadline':NOW+3600}
NATIVE = lambda: True
ATTEMPT = '20261205T040000Z-11111111-1111-4111-8111-111111111111'


def enqueue_process(root, invocation, barrier):
    queue = Ledger(root, owner_uid=os.geteuid())
    barrier.wait()
    queue.enqueue(Tick(invocation, 'hiaimediaen', 100, 1000, 'b'*64), 100)
    queue.close()


class QueueTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory(prefix='TEST-coordination-',dir=HERE)
        self.root = Path(self.scratch.name)
        self.queue = Ledger(self.root, owner_uid=os.geteuid())

    def tearDown(self):
        self.queue.close();self.scratch.cleanup()

    def tick(self, source='main', invocation='1'*32, deadline=None):
        tick = Tick(invocation,source,NOW,deadline if deadline is not None else NOW+900,'b'*64)
        self.queue.enqueue(tick,NOW)
        return tick

    def claimed(self):
        tick=self.tick();claim=self.queue.claim(OWNER,'main',NOW+1,NATIVE,1, 'b'*64)
        self.assertEqual(claim['id'],tick.identity)
        return tick,claim

    def running(self):
        tick,claim=self.claimed()
        self.queue.launch_intent(tick.identity,claim['claim'],OWNER,NOW+2,NATIVE)
        binding=self.queue.bind_attempt(tick.identity,claim['claim'],OWNER,ATTEMPT,'c'*64,
            'collection-20261205-04-'+ATTEMPT.split('-',1)[1],NOW+3,NATIVE)
        return tick,claim,binding

    def receipt(self,binding,status='COMPLETED'):
        return {'version':1,'binding_sha256':sha(binding),'attempt':ATTEMPT,'started_sha256':'c'*64,
                'artifact':binding['artifact'],'artifact_sha256':'d'*64,'state_sha256':'e'*64,
                'native_proof_sha256':'f'*64,'status':status,'completed_at':NOW+4}

    def test_simultaneous_duplicate_ticks_create_one_durable_request(self):
        self.queue.close()
        context=multiprocessing.get_context('fork');barrier=context.Barrier(3)
        children=[context.Process(target=enqueue_process,args=(self.root,'2'*32,barrier)) for _ in range(2)]
        for child in children:child.start()
        barrier.wait()
        for child in children:child.join(10);self.assertEqual(child.exitcode,0)
        self.queue=Ledger(self.root,owner_uid=os.geteuid())
        self.assertEqual(self.queue.db.execute('SELECT count(*) FROM tickets').fetchone()[0],1)

    def test_busy_native_gate_never_claims_or_discards_durable_tick(self):
        tick=self.tick()
        with self.assertRaises(Refusal):self.queue.claim(OWNER,'main',NOW+1,lambda:False,1, 'b'*64)
        self.assertEqual(self.queue.get(tick.identity)['state'],'QUEUED')
        self.queue.defer(tick.identity,NOW+2,'native-busy')
        self.assertEqual(self.queue.get(tick.identity)['reason'],'native-busy')

    def test_crash_before_launch_can_requeue_only_after_exact_dead_owner_proof(self):
        tick,claim=self.claimed()
        with self.assertRaises(Refusal):self.queue.recover_owner(tick.identity,NOW+2,lambda _:False,NATIVE)
        self.assertEqual(self.queue.recover_owner(tick.identity,NOW+2,lambda owner:owner==OWNER,NATIVE),'QUEUED')
        self.assertEqual(self.queue.get(tick.identity)['claim'],claim['claim'])

    def test_crash_after_launch_intent_remains_unknown_after_restart(self):
        tick,claim=self.claimed();self.queue.launch_intent(tick.identity,claim['claim'],OWNER,NOW+2,NATIVE)
        self.queue.close();self.queue=Ledger(self.root,owner_uid=os.geteuid())
        self.assertEqual(self.queue.recover_owner(tick.identity,NOW+3,lambda _:True,NATIVE),'UNKNOWN')
        self.tick('hiaimediaen','3'*32)
        self.assertIsNone(self.queue.claim(OWNER,'main',NOW+4,NATIVE,1, 'b'*64))

    def test_missing_stale_and_contradictory_terminal_evidence_becomes_unknown(self):
        tick,claim,binding=self.running();receipt=self.receipt(binding);receipt['attempt']=ATTEMPT.replace('040000','050000')
        self.assertEqual(self.queue.finish(tick.identity,claim['claim'],receipt,NOW+5,lambda *_:True),'UNKNOWN')
        self.assertIsNone(self.queue.claim(OWNER,'main',NOW+6,NATIVE,1, 'b'*64))

    def test_partial_and_provider_deferred_are_honest_terminal_outcomes(self):
        for index,status in enumerate(('PARTIAL','DEFERRED')):
            tick=Tick(str(index+4)*32,'hiaimediaen',NOW,NOW+900,'b'*64);self.queue.enqueue(tick,NOW)
            owner=dict(OWNER,unit='social-monitor-telegram-channel.service')
            claim=self.queue.claim(owner,'hiaimediaen',NOW+1,NATIVE,1, 'b'*64);self.queue.launch_intent(tick.identity,claim['claim'],owner,NOW+2,NATIVE)
            attempt=ATTEMPT.replace('040000',f'04000{index}')
            binding=self.queue.bind_attempt(tick.identity,claim['claim'],owner,attempt,'c'*64,
                'telegram-hiaimediaen-20261205-04-'+attempt.split('-',1)[1],NOW+3,NATIVE)
            receipt=self.receipt(binding,status);receipt['attempt']=attempt
            self.assertEqual(self.queue.finish(tick.identity,claim['claim'],receipt,NOW+5,lambda *_:True),status)

    def test_cancel_after_claim_is_not_no_effects_and_deadline_does_not_unlock(self):
        tick,claim=self.claimed();self.queue.cancel(tick.identity,NOW+2)
        self.assertEqual(self.queue.get(tick.identity)['state'],'UNKNOWN')
        self.assertIsNone(self.queue.claim(OWNER,'main',NOW+901,NATIVE,1, 'b'*64))

    def test_expired_queued_work_is_proven_unlaunched(self):
        tick=self.tick(deadline=NOW+2)
        self.assertIsNone(self.queue.claim(OWNER,'main',NOW+3,NATIVE,1, 'b'*64))
        self.assertEqual(self.queue.get(tick.identity)['state'],'NO_EFFECTS')

    def test_legacy_unknown_is_never_erased_by_later_green_or_new_tick(self):
        tick=self.tick('hiaimediaen');self.queue.legacy_unknown(tick,'f'*64,NOW+1)
        self.tick('tldrtech','2'*32)
        self.assertIsNone(self.queue.claim(OWNER,'main',NOW+3,NATIVE,1, 'b'*64))
        self.assertEqual(self.queue.get(tick.identity)['state'],'UNKNOWN')

    def test_consistent_private_backup_preserves_claim_journal(self):
        tick,_=self.claimed();path=self.root/'queue-backup.sqlite';self.queue.backup(path)
        db=sqlite3.connect(path)
        self.assertEqual(db.execute('SELECT state FROM tickets WHERE id=?',(tick.identity,)).fetchone()[0],'CLAIMED')
        self.assertEqual(db.execute('SELECT count(*) FROM events').fetchone()[0],2);db.close()
        with self.assertRaises(Refusal):self.queue.backup(path)
