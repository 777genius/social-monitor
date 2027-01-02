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


class ReconciledMainEvidenceTests(unittest.TestCase):
    def fixture(self):
        from terminal_evidence import main_reconciled_proof
        binding=TerminalEvidenceTests().binding()
        started=b'STARTED mode=current-slot date=2026-12-05 artifact=TEST-owned-fixture before=10,10 slot=04\n'
        binding['started_sha256']=digest(started)
        failed=(b'FAILED_POSSIBLE_WRITES mode=current-slot date=2026-12-05 '
                b'artifact=TEST-owned-fixture collector_exit=1 exit=1 before=10,10 after=12,12 slot=04\n')
        artifact='f'*64
        native=(f'PARTIAL id={binding["attempt"]} state_sha256={digest(failed)} '
                f'artifact_sha256={artifact} evidence_sha256={"e"*64} '
                f'fired_sha256={"a"*64} watchdog_at=2026-12-05T04:31:00Z '
                'role_closed=1 container_absent=1 before=10,10 after=12,12 '
                f'operator=test contract=2 id={binding["attempt"]} state_sha256={digest(failed)} '
                f'artifact_sha256={artifact} after=12,12 at=2026-12-06T00:00:00Z\n').encode()
        state=(f'PARTIAL_RECONCILED mode=current-slot date=2026-12-05 artifact=TEST-owned-fixture '
               f'failed_sha256={digest(failed)} artifact_sha256={artifact} receipt_sha256={digest(native)} '
               'before=10,10 after=12,12 slot=04\n').encode()
        proof=(f'sha256={digest(state)} failed_sha256={digest(failed)} artifact_sha256={artifact} '
               f'receipt_sha256={digest(native)}\n').encode()
        return main_reconciled_proof,[binding,started,state,failed,proof,native,artifact,100]

    def test_closes_as_partial_using_failed_completion_time(self):
        fn,args=self.fixture()
        result=fn(*args)
        self.assertEqual((result['status'],result['completed_at']),('PARTIAL',100))
        self.assertEqual(result['state_sha256'],digest(args[2]))

    def test_rejects_tampering_and_wrong_attempt(self):
        fn,args=self.fixture()
        for index in (1,2,3,4,5):
            changed=args.copy();changed[index]+=b'changed'
            with self.subTest(index=index),self.assertRaises(Refusal):fn(*changed)
        changed=args.copy();changed[0]=dict(args[0],attempt='20261205T040000Z-22222222-2222-4222-8222-222222222222')
        with self.assertRaises(Refusal):fn(*changed)
        changed=args.copy();changed[6]='a'*64
        with self.assertRaises(Refusal):fn(*changed)

    def test_rejects_missing_identity_even_when_all_fields_omit_it(self):
        fn,args=self.fixture()
        args[1]=args[1].replace(b' slot=04',b'')
        args[0]=dict(args[0],started_sha256=digest(args[1]))
        args[2]=args[2].replace(b' slot=04',b'')
        args[3]=args[3].replace(b' slot=04',b'')
        with self.assertRaises(Refusal):fn(*args)
