"""Actual executor paths with non-text comm and suspend-separated clocks."""
import io
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import executor
from policy import Refusal
from test_executor import BOOT, UNIT, snapshot


class ExecutorRound2Tests(unittest.TestCase):
    def stat(self,start=b'987'):
        return b'100 (nonroot\xff ) name) '+b' '.join([b'S',b'1']+[b'0']*17+[start,b'654321'])

    def test_non_utf8_replacement_birth_remains_readable(self):
        with patch.object(Path,'read_bytes',return_value=self.stat()), patch.object(Path,'read_text',side_effect=AssertionError('comm must not decode')):
            self.assertEqual(executor.process_birth(100),{'pid':100,'ppid':1,'start_ticks':'987'})
        props,chain=snapshot();owner=executor.observe_snapshot(UNIT,props,chain,BOOT,2000000,10000)
        with patch.object(Path,'read_bytes',return_value=self.stat()), patch.object(Path,'read_text',return_value=BOOT):
            self.assertTrue(executor.exact_owner_dead(owner))
        with patch.object(Path,'read_bytes',return_value=self.stat(b'20')), patch.object(Path,'read_text',return_value=BOOT):
            self.assertFalse(executor.exact_owner_dead(owner))

    def test_malformed_numeric_birth_and_unreadable_identity_fail_closed(self):
        for raw in (self.stat(b'\xff'),self.stat(b'-1'),b'bad-stat'):
            with patch.object(Path,'read_bytes',return_value=raw), self.assertRaisesRegex(Refusal,'executor-process-stat'):
                executor.process_birth(100)
        with patch.object(Path,'read_bytes',side_effect=PermissionError):
            with self.assertRaises(PermissionError):executor.process_birth(100)

    def observe_extra(self,started_ticks,boottime,monotonic,with_elapsed_bound=False):
        props,chain=snapshot();chain[1]['start_ticks']=str(started_ticks);chain[0]['start_ticks']=str(started_ticks+1)
        props['InactiveExitTimestampMonotonic']='1000000'
        encoded=''.join(k+'='+props[k]+'\n' for k in executor.PROPERTIES).encode()
        argv=b'\0'.join(x.encode() for x in ('/usr/bin/timeout','--signal=TERM','--kill-after=45s','35m','/usr/local/sbin/social-monitor-posts-once','telegram-channel','tldrtech'))+b'\0'
        router=SimpleNamespace(st_dev=1,st_ino=2)
        clock_boot=getattr(executor.time,'CLOCK_BOOTTIME',7)
        def clock(k):return int((boottime if k==clock_boot else monotonic)*1000000000)
        def readlink(p):return '/usr/bin/timeout' if str(p)=='/proc/101/exe' else '/usr/bin/bash'
        with patch.object(executor.os,'geteuid',return_value=0),patch.object(executor.os,'getpid',return_value=102),patch.object(executor,'process',side_effect=lambda pid:dict(next(p for p in chain if p['pid']==pid))),patch.object(executor.subprocess,'run',return_value=SimpleNamespace(returncode=0,stdout=encoded)),patch.object(Path,'read_text',return_value=BOOT),patch.object(Path,'lstat',return_value=router),patch.object(executor.os,'stat',return_value=router),patch.object(executor.os,'readlink',side_effect=readlink),patch.object(Path,'open',side_effect=lambda *a,**k:io.BytesIO(argv)),patch.object(executor.os,'sysconf',return_value=100),patch.object(executor.time,'CLOCK_BOOTTIME',clock_boot,create=True),patch.object(executor.time,'clock_gettime_ns',side_effect=clock),patch.object(executor.time,'time',return_value=10000):
            return executor.observe(102,with_elapsed_bound=with_elapsed_bound)

    def test_post_suspend_birth_later_than_monotonic_is_valid(self):
        # timeout born BOOT900, nowBOOT1000, but MONO200 after earlier suspend.
        self.assertEqual(self.observe_extra(90000,1000,200)['deadline'],12000)

    def test_suspend_after_timeout_birth_consumes_actual_elapsed_budget(self):
        # timeout born100, BOOT2000, MONO200: 1900 elapsed, not100.
        self.assertEqual(self.observe_extra(10000,2000,200)['deadline'],10200)

    def test_without_suspend_same_clock_values_preserve_deadline(self):
        self.assertEqual(self.observe_extra(10000,200,200)['deadline'],12000)

    def test_ephemeral_boot_bound_has_no_owner_wire_fields(self):
        owner,bound=self.observe_extra(10000,2000,200,with_elapsed_bound=True)
        self.assertEqual(set(owner),{'boot_id','pid','start_ticks','invocation','unit','deadline'})
        self.assertEqual(bound,2200*1000000000)
        self.assertEqual(owner['deadline'],10200)
