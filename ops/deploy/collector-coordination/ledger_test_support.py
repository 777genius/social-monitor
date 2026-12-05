"""Shared scratch ledger fixture; no TestCase or collected tests."""
import datetime as dt
import os
from pathlib import Path
import tempfile

from ledger import Ledger
from policy import Tick, sha

HERE = Path(__file__).resolve().parent
NOW = int(dt.datetime(2026,12,5,4,tzinfo=dt.timezone.utc).timestamp())
OWNER = {'boot_id':'11111111-1111-4111-8111-111111111111','pid':100,'start_ticks':'20','invocation':'a'*32,'unit':'social-monitor-posts-auto-current.service','deadline':NOW+3600}
NATIVE = lambda: True
ATTEMPT = '20261205T040000Z-11111111-1111-4111-8111-111111111111'


class LedgerFixture:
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
