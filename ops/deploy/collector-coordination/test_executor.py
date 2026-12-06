"""Synthetic manager/process observations only, never real service launch checks."""
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import executor

from executor import PROPERTIES, observe_snapshot
from policy import Refusal

BOOT = '11111111-1111-4111-8111-111111111111'
UNIT = 'social-monitor-telegram-extra.service'


def snapshot():
    properties = dict.fromkeys(PROPERTIES, '0')
    properties.update(InvocationID='b'*32, MainPID='100',
                      ExecStart='{ path=/var/lib/platform/social-monitor/tg-extra/run-channels.sh ; argv[]=/var/lib/platform/social-monitor/tg-extra/run-channels.sh ; pid=100 ; }', ActiveState='active',
                      SubState='running', RuntimeMaxUSec='1h 15min', TimeoutStopUSec='45s',
                      InactiveExitTimestampMonotonic='1000000')
    chain = [{'pid': 102, 'ppid': 101, 'start_ticks': '22', 'cgroup': '/system.slice/'+UNIT},
             {'pid': 101, 'ppid': 100, 'start_ticks': '21', 'cgroup': '/system.slice/'+UNIT},
             {'pid': 100, 'ppid': 1, 'start_ticks': '20', 'cgroup': '/system.slice/'+UNIT}]
    return properties, chain


def main_snapshot(main_pid='100', control_pid='0'):
    unit = 'social-monitor-posts-auto-current.service'
    properties, chain = snapshot()
    properties.update(MainPID=main_pid, ControlPID=control_pid, SubState='start',
                      ActiveState='activating', TimeoutStartUSec='1h',
                      TimeoutStopUSec='1min 30s',
                      ExecStart='{ path=/usr/local/sbin/social-monitor-posts-once ; argv[]=/usr/local/sbin/social-monitor-posts-once current-slot ; pid=100 ; }')
    for process in chain:process['cgroup']='/system.slice/'+unit
    return properties, chain


class ExecutorTests(unittest.TestCase):
    def test_actual_executor_invocation_is_independent_from_old_trigger(self):
        properties, chain = snapshot()
        owner = observe_snapshot(UNIT, properties, chain, BOOT, 3601000000, 10000)
        self.assertEqual((owner['invocation'], owner['pid'], owner['deadline']), ('b'*32, 100, 10900))

    def test_forged_parent_cgroup_pid_reuse_and_changed_budget_refuse(self):
        for mutate in (lambda p,c: c[0].update(ppid=99),
                       lambda p,c: c[1].update(cgroup='/system.slice/other.service'),
                       lambda p,c: c[1].update(start_ticks='99'),
                       lambda p,c: p.update(RuntimeMaxUSec='infinity'),
                       lambda p,c: p.update(InvocationID='0'*32)):
            properties, chain = snapshot();mutate(properties,chain)
            with self.assertRaises(Refusal):observe_snapshot(UNIT, properties, chain, BOOT, 2000000, 10000)

    def test_main_uses_control_pid_and_original_oneshot_budget(self):
        unit = 'social-monitor-posts-auto-current.service'
        properties, chain = main_snapshot('0', '100')
        owner = observe_snapshot(unit,properties,chain,BOOT,1000001,10000)
        self.assertEqual(owner['deadline'],13599)

    def test_unrelated_active_process_is_not_the_service_leader(self):
        properties, chain = snapshot();chain[-1]['pid']=99
        with self.assertRaises(Refusal):observe_snapshot(UNIT,properties,chain,BOOT,2000000,10000)

    def observe_main(self, properties, chain, *, closing=None):
        """Exercise observe/process with synthetic /proc and manager IO only."""
        processes={item['pid']:item for item in chain}
        def read_bytes(path):
            self.assertEqual(path.name, 'stat')
            item=processes[int(path.parent.name)]
            fields=['S',str(item['ppid'])]+['0']*17+[item['start_ticks'],'0']
            return (str(item['pid'])+' (synthetic) '+' '.join(fields)).encode()
        def read_text(path):
            if str(path)=='/proc/sys/kernel/random/boot_id':return BOOT
            item=processes[int(path.parent.name)]
            if path.name=='status':return 'Uid:\t0\t0\t0\t0\n'
            self.assertEqual(path.name, 'cgroup')
            return '0::'+item['cgroup']+'\n'
        router=SimpleNamespace(st_dev=1,st_ino=2)
        def script_stat(path):
            if str(path)=='/proc/100/fd/255':return router
            raise FileNotFoundError
        encode=lambda props:''.join(key+'='+props[key]+'\n' for key in PROPERTIES).encode()
        observations=[SimpleNamespace(returncode=0,stdout=encode(value))
                      for value in (properties, closing or properties)]
        with ExitStack() as stack:
            stack.enter_context(patch.object(executor.os,'geteuid',return_value=0))
            stack.enter_context(patch.object(executor.os,'getpid',return_value=102))
            manager=stack.enter_context(patch.object(executor.subprocess,'run',side_effect=observations))
            stack.enter_context(patch.object(Path,'read_bytes',read_bytes))
            stack.enter_context(patch.object(Path,'read_text',read_text))
            stack.enter_context(patch.object(Path,'lstat',return_value=router))
            stack.enter_context(patch.object(executor.os,'stat',side_effect=script_stat))
            stack.enter_context(patch.object(executor.time,'CLOCK_BOOTTIME',7,create=True))
            stack.enter_context(patch.object(executor.time,'clock_gettime_ns',return_value=2000000000))
            stack.enter_context(patch.object(executor.time,'time',return_value=10000))
            owner=executor.observe(100)
            self.assertEqual(manager.call_count,2)
            self.assertTrue(all(call.args[0][:2]==['/usr/bin/systemctl','show']
                                for call in manager.call_args_list))
            return owner

    def test_observe_accepts_main_pid_and_control_pid_oneshot_forms(self):
        for main,control in (('100','0'),('0','100')):
            properties,chain=main_snapshot(main,control)
            with self.subTest(main=main,control=control):
                owner=self.observe_main(properties,chain)
                self.assertEqual((owner['pid'],owner['start_ticks'],owner['deadline']),
                                 (100,'20',13599))

    def test_main_rejects_ambiguous_missing_and_malformed_pid_pairs(self):
        for main,control in (('100','101'),('100','100'),('0','0'),('1','0'),
                             ('0','1'),('0100','0'),('0','0100'),('-1','0'),
                             ('','100'),('100','bad'),('100',None)):
            properties,chain=main_snapshot(main,control)
            with self.subTest(main=main,control=control):
                with self.assertRaises(Refusal):
                    observe_snapshot('social-monitor-posts-auto-current.service',
                                     properties,chain,BOOT,2000000,10000)
                # IO encoding needs strings; malformed manager fields remain
                # covered above, while both live forms exercise observe itself.
                if type(main) is str and type(control) is str:
                    with self.assertRaises(Refusal):self.observe_main(properties,chain)

    def test_observe_main_preserves_lineage_execstart_and_readback_guards(self):
        for kind in ('foreign-parent','foreign-cgroup','execstart-pid','manager-changed'):
            properties,chain=main_snapshot();closing=None
            if kind=='foreign-parent':
                chain[0]['ppid']=999
                chain.append({'pid':999,'ppid':1,'start_ticks':'19',
                              'cgroup':chain[0]['cgroup']})
            elif kind=='foreign-cgroup':chain[1]['cgroup']='/system.slice/foreign.service'
            elif kind=='execstart-pid':properties['ExecStart']=properties['ExecStart'].replace('pid=100','pid=999')
            else:closing={**properties,'InvocationID':'c'*32}
            with self.subTest(kind=kind),self.assertRaises(Refusal):
                self.observe_main(properties,chain,closing=closing)
