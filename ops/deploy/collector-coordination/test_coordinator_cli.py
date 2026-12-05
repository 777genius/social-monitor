"""Disposable SQLite and synthetic main observations; no actual service/provider calls."""
import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

import coordinator
from executor import PROPERTIES, observe_snapshot
from ledger import Ledger
from policy import Refusal

HERE=Path(__file__).resolve().parent
UNIT='social-monitor-posts-auto-current.service'
BOOT='11111111-1111-4111-8111-111111111111'
NOW=1796486400
PRIVATE='SYNTHETIC_PRIVATE_MARKER'


def main_snapshot():
    properties=dict.fromkeys(PROPERTIES,'0')
    properties.update(InvocationID='a'*32,MainPID='0',ControlPID='100',
        InactiveExitTimestampMonotonic='1000000',ActiveState='activating',SubState='start',
        RuntimeMaxUSec='infinity',TimeoutStartUSec='1h',TimeoutStopUSec='1min 30s',
        ExecStart='{ path=/usr/local/sbin/social-monitor-posts-once ; argv[]=/usr/local/sbin/social-monitor-posts-once current-slot ; pid=100 ; }')
    chain=[{'pid':101,'ppid':100,'start_ticks':'21','cgroup':'/system.slice/'+UNIT},
           {'pid':100,'ppid':1,'start_ticks':'20','cgroup':'/system.slice/'+UNIT}]
    return properties,chain


class CoordinatorCliTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='TEST-coordinator-cli-',dir=HERE)
        self.root=Path(self.tmp.name);(self.root/'coordination').mkdir(mode=0o700)
        self.uid=os.geteuid();self.properties,self.chain=main_snapshot();self.observed=[]

    def tearDown(self):self.tmp.cleanup()

    def owner(self,caller_pid,**options):
        self.observed.append((caller_pid,options))
        return observe_snapshot(UNIT,self.properties,self.chain,BOOT,1000001,NOW)

    def run_cli(self,*,observe=None,ledger=None,release=None,source='main'):
        stdout=io.StringIO();stderr=io.StringIO()
        factory=ledger or Mock(side_effect=lambda root:Ledger(root,owner_uid=self.uid))
        machine=types.SimpleNamespace(read_text=lambda: 'b28fc7b17042414386eb9b114046e50c\n')
        def path(value):return machine if str(value)=='/etc/machine-id' else Path(value)
        with contextlib.ExitStack() as stack:
            for target,value in (('LIB',HERE),('STATE',self.root),('Path',path),
                                 ('Ledger',factory),('observe',observe or self.owner),
                                 ('release',release or (lambda _: 'b'*64))):
                stack.enter_context(patch.object(coordinator,target,value))
            stack.enter_context(patch.object(coordinator.os,'geteuid',return_value=0))
            stack.enter_context(patch.object(coordinator.time,'time',return_value=NOW))
            stack.enter_context(patch.object(coordinator.sys,'argv',
                ['coordinator.py','enqueue','--caller-pid','100','--source',source]))
            stack.enter_context(contextlib.redirect_stdout(stdout))
            stack.enter_context(contextlib.redirect_stderr(stderr))
            code=coordinator.cli()
        return code,stdout.getvalue(),stderr.getvalue(),factory

    def rows(self):
        path=self.root/'coordination/collector-queue.sqlite'
        if not path.exists():return []
        db=sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)
        try:return db.execute('SELECT id,source,state,owner,attempt FROM tickets').fetchall()
        finally:db.close()

    def diagnosis(self,result):
        code,stdout,stderr,_=result
        self.assertEqual((code,stdout),(75,''))
        prefix='COLLECTOR_COORDINATION_REFUSED '
        self.assertTrue(stderr.startswith(prefix));self.assertNotIn(PRIVATE,stderr)
        value=json.loads(stderr.removeprefix(prefix));self.assertEqual(set(value),{'stage','code','class'})
        return value

    def test_main_enqueue_both_pid_forms_are_idempotent_and_keep_native_effects_unclaimed(self):
        for main,control in (('0','100'),('100','0')):
            self.properties.update(MainPID=main,ControlPID=control)
            with self.subTest(main=main,control=control):
                first=self.run_cli();second=self.run_cli()
                self.assertEqual((first[0],first[2],second[0],second[2]),(0,'',0,''))
                self.assertRegex(first[1],r'^[0-9a-f]{64}\n$');self.assertEqual(first[1],second[1])
                self.assertEqual(self.rows(),[(first[1].strip(),'main','QUEUED',None,None)])
        self.assertEqual(self.observed,[(100,{'require_router':True})]*4)

    def test_main_ambiguous_pid_pair_refuses_before_queue_creation(self):
        self.properties.update(ControlPID='101',MainPID='100')
        result=self.run_cli()
        self.assertEqual(self.diagnosis(result),
            {'stage':'executor','code':'executor-service-leader','class':'Refusal'})
        result[3].assert_not_called();self.assertEqual(self.rows(),[])

    def test_changed_oneshot_budget_stays_refused_before_queue_creation(self):
        self.properties['TimeoutStartUSec']='2h'
        result=self.run_cli()
        self.assertEqual(self.diagnosis(result),
            {'stage':'executor','code':'executor-main-budget','class':'Refusal'})
        result[3].assert_not_called();self.assertEqual(self.rows(),[])

    def test_source_isolation_remains_enforced_after_synthetic_main_observation(self):
        result=self.run_cli(source='hiaimediaen')
        self.assertEqual(self.diagnosis(result),
            {'stage':'enqueue','code':'enqueue-executor-source','class':'Refusal'})
        self.assertEqual(self.rows(),[])

    def test_refusal_identifies_release_stage_without_exporting_any_unlisted_code(self):
        for code,expected in (('source-release-changed','source-release-changed'),
                              (PRIVATE,'unclassified'),('executor-manager-shape '+PRIVATE,'unclassified')):
            with self.subTest(code=expected):
                result=self.run_cli(release=Mock(side_effect=Refusal(code)))
                self.assertEqual(self.diagnosis(result),
                    {'stage':'release','code':expected,'class':'Refusal'})
                self.assertEqual(self.rows(),[])

    def test_ledger_error_keeps_only_allowlisted_class_and_no_error_body(self):
        result=self.run_cli(ledger=Mock(side_effect=sqlite3.OperationalError(PRIVATE)))
        self.assertEqual(self.diagnosis(result),
            {'stage':'ledger','code':'unclassified','class':'OperationalError'})
        self.assertEqual(self.rows(),[])

    def test_subprocess_arguments_and_output_are_never_formatted(self):
        error=subprocess.TimeoutExpired([PRIVATE],5,output=PRIVATE,stderr=PRIVATE)
        result=self.run_cli(observe=Mock(side_effect=error))
        self.assertEqual(self.diagnosis(result),
            {'stage':'executor','code':'unclassified','class':'TimeoutExpired'})
        result[3].assert_not_called()

    def test_unknown_exception_class_and_stringification_are_never_exported(self):
        class SyntheticPrivateError(Exception):
            def __str__(self):raise AssertionError('exception body must not be read')
        result=self.run_cli(observe=Mock(side_effect=SyntheticPrivateError(PRIVATE)))
        self.assertEqual(self.diagnosis(result),
            {'stage':'executor','code':'unclassified','class':'UnknownError'})
        self.assertNotIn('SyntheticPrivateError',result[2]);result[3].assert_not_called()


if __name__=='__main__':unittest.main()
