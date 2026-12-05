"""Synthetic manager/process observations only, never real service launch checks."""
import unittest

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
        properties, chain = snapshot()
        properties.update(MainPID='0', ControlPID='100', SubState='start', ActiveState='activating',
                          TimeoutStartUSec='1h',TimeoutStopUSec='1min 30s',ExecStart='{ path=/usr/local/sbin/social-monitor-posts-once ; argv[]=/usr/local/sbin/social-monitor-posts-once current-slot ; pid=100 ; }')
        for p in chain:p['cgroup']='/system.slice/'+unit
        owner = observe_snapshot(unit,properties,chain,BOOT,1000001,10000)
        self.assertEqual(owner['deadline'],13599)

    def test_unrelated_active_process_is_not_the_service_leader(self):
        properties, chain = snapshot();chain[-1]['pid']=99
        with self.assertRaises(Refusal):observe_snapshot(UNIT,properties,chain,BOOT,2000000,10000)
