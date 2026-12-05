import hashlib
import json
import unittest
from terminal_evidence import digest, main_proof, telegram_proof
from policy import Refusal


class TerminalEvidenceTests(unittest.TestCase):
    def binding(self,source='main'):
        return {'attempt':'20261205T040000Z-11111111-1111-4111-8111-111111111111',
                'artifact':'TEST-owned-fixture','source':source,'release_sha256':'b'*64,
                'started_sha256':'a'*64,'ticket':'c'*64,'claim':'d'*64,'invocation':'1'*32,
                'executor':{'invocation':'2'*32},'version':1}

    def main(self,status='COMPLETED_VALIDATED'):
        binding=self.binding();started=b'STARTED mode=current-slot date=2026-12-05 artifact=TEST-owned-fixture slot=04\n'
        state=f'{status} mode=current-slot date=2026-12-05 artifact=TEST-owned-fixture slot=04 exit=0\n'.encode()
        proof=f'sha256={digest(state)} artifact_sha256={"f"*64}\n'.encode()
        seal=f'state_sha256={digest(state)} proof_sha256={digest(proof)}\n'.encode()
        return binding,started,state,proof,seal

    def test_main_completed_and_partial_require_own_slot_seal(self):
        for status,outcome in (('COMPLETED_VALIDATED','COMPLETED'),('COMPLETED_PARTIAL','PARTIAL')):
            args=self.main(status)
            receipt=main_proof(*args,'f'*64,100)
            self.assertEqual(receipt['status'],outcome)
            for index in (2,3,4):
                changed=list(args);changed[index]+=b'changed'
                with self.assertRaises(Refusal):main_proof(*changed,'f'*64,100)

    def test_tg_partial_deferred_and_complete_keep_exact_native_proof(self):
        binding=self.binding('hiaimediaen')
        started=b'STARTED mode=telegram-channel date=2026-12-05 artifact=TEST-owned-fixture\n'
        state=('COMPLETED_VALIDATED mode=telegram-channel date=2026-12-05 artifact=TEST-owned-fixture '
               'release_sha256='+'b'*64+'\n').encode()
        for status,outcome in (('complete','COMPLETED'),('partial','PARTIAL'),('deferred','DEFERRED')):
            result=json.dumps({'status':status}).encode()
            proof=json.dumps({'attemptId':binding['attempt'],'startedStateSha256':digest(started),
                 'stateSha256':digest(state),'resultSha256':digest(result),'releaseSha256':'b'*64,'completedAt':99}).encode()
            receipt=telegram_proof(binding,started,state,proof,result,100)
            self.assertEqual((receipt['status'],receipt['completed_at']),(outcome,99))
            with self.assertRaises(Refusal):telegram_proof(binding,started,state,proof,result+b' ',100)

    def test_tg_terminal_cannot_be_substituted_for_main_slot_seal(self):
        args=self.main()
        with self.assertRaises(Refusal):main_proof(*args[:-1],b'{"completedAt":100}\n','f'*64,100)
