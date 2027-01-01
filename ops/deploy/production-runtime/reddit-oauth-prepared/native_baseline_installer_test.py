"""Focused installer contract tests; native Linux Q qualification is separate."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import metadata_census
spec = importlib.util.spec_from_file_location('native_baseline_installer', HERE / 'native_baseline_installer.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class PublishTest(unittest.TestCase):
    def test_complete_publication_is_no_replace(self):
        with tempfile.TemporaryDirectory() as directory:
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                installer._publish(fd, b'first')
                installer._publish(fd, b'first')
                with self.assertRaises(FileExistsError):
                    installer._publish(fd, b'second')
                self.assertEqual((Path(directory) / 'reddit-oauth-baseline.json').read_bytes(), b'first')
                self.assertEqual(os.listdir(directory), ['reddit-oauth-baseline.json'])
            finally:
                os.close(fd)

    def test_interrupted_baseline_publication_resumes_without_replacement(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);final=root/'reddit-oauth-baseline.json';pending=root/'.reddit-oauth-baseline.json.pending'
            fd=os.open(directory,os.O_RDONLY | os.O_DIRECTORY)
            try:
                pending.write_bytes(b'fir');pending.chmod(0o600)
                installer._publish(fd,b'first')
                self.assertEqual(final.read_bytes(),b'first');self.assertFalse(pending.exists())
                final.unlink();pending.write_bytes(b'first');pending.chmod(0o600);os.link(pending,final)
                installer._publish(fd,b'first')
                self.assertEqual(final.read_bytes(),b'first');self.assertFalse(pending.exists())
                self.assertEqual(final.stat().st_nlink,1)
                final.unlink();pending.write_bytes(b'wrong');pending.chmod(0o600)
                with self.assertRaisesRegex(ValueError,'unrelated pending baseline'):
                    installer._publish(fd,b'first')
                self.assertFalse(final.exists());self.assertEqual(pending.read_bytes(),b'wrong')
            finally:
                os.close(fd)

    def test_sigkill_around_link_can_be_resumed(self):
        script = r"""
import importlib.util, os, signal, sys
spec=importlib.util.spec_from_file_location('native_baseline_installer',sys.argv[1])
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
fd=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY)
original=os.link
def interrupted(*args,**kwargs):
    if sys.argv[3]=='after': original(*args,**kwargs)
    os.kill(os.getpid(),signal.SIGKILL)
module.os.link=interrupted
module._publish(fd,b'first')
"""
        for when in ('before','after'):
            with self.subTest(when=when), tempfile.TemporaryDirectory() as directory:
                killed=subprocess.run([sys.executable,'-c',script,str(HERE/'native_baseline_installer.py'),directory,when],
                                      capture_output=True,timeout=5)
                self.assertEqual(killed.returncode,-9)
                root=Path(directory);pending=root/'.reddit-oauth-baseline.json.pending';final=root/'reddit-oauth-baseline.json'
                self.assertTrue(pending.is_file())
                self.assertEqual(final.exists(),when=='after')
                fd=os.open(directory,os.O_RDONLY | os.O_DIRECTORY)
                try: installer._publish(fd,b'first')
                finally: os.close(fd)
                self.assertEqual(final.read_bytes(),b'first')
                self.assertFalse(pending.exists());self.assertEqual(final.stat().st_nlink,1)

    def test_candidate_pin_is_durable_and_not_replaced(self):
        with tempfile.TemporaryDirectory() as directory:
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                installer._publish(fd, b'pin', name='reddit-oauth-baseline-pin.candidate.json')
                with self.assertRaises(FileExistsError):
                    installer._publish(fd, b'changed', name='reddit-oauth-baseline-pin.candidate.json')
                self.assertEqual((Path(directory) / 'reddit-oauth-baseline-pin.candidate.json').read_bytes(), b'pin')
                self.assertEqual(os.listdir(directory), ['reddit-oauth-baseline-pin.candidate.json'])
            finally:
                os.close(fd)

    def test_existing_symlink_is_not_followed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'target').write_bytes(b'unchanged')
            (root / 'reddit-oauth-baseline.json').symlink_to(root / 'target')
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                with self.assertRaises(OSError):
                    installer._publish(fd, b'unsafe')
                self.assertEqual((root / 'target').read_bytes(), b'unchanged')
            finally:
                os.close(fd)


class BaselineTest(unittest.TestCase):
    def test_canonical_baseline_and_pins_are_required(self):
        op = SimpleNamespace(encoded=lambda obj: (json.dumps(obj, sort_keys=True, separators=(',', ':')) + '\n').encode())
        census = {'version': 1, 'receipt': None}
        body = {'version': 1, 'census': census, 'census_sha256': metadata_census._digest(census),
                'q_sha256': metadata_census.Q_QUERY_SHA256,
                'census_sql_sha256': metadata_census.CENSUS_SQL_SHA256,
                'migration_sha256': metadata_census.MIGRATION_SHA256}
        raw = op.encoded(body)
        self.assertEqual(installer._parse_baseline(raw, op, metadata_census), body)
        with self.assertRaisesRegex(ValueError, 'canonical'):
            installer._parse_baseline(raw + b' ', op, metadata_census)
        for field in ('q_sha256', 'census_sql_sha256', 'migration_sha256', 'census_sha256'):
            altered = dict(body, **{field: '0' * 64})
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'pin changed'):
                installer._parse_baseline(op.encoded(altered), op, metadata_census)
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            installer._parse_baseline(b'{"version":1,"version":1}', op, metadata_census)


    def test_native_reader_checks_custody_and_rejects_rebinding(self):
        op = SimpleNamespace(STATE=Path('/fixed'), MAX_JSON=10000,
                             encoded=lambda obj: (json.dumps(obj, sort_keys=True, separators=(',', ':')) + '\n').encode())
        baseline = {'version': 1, 'receipt': None}
        body = {'version': 1, 'census': baseline, 'census_sha256': metadata_census._digest(baseline),
                'q_sha256': metadata_census.Q_QUERY_SHA256,
                'census_sql_sha256': metadata_census.CENSUS_SQL_SHA256,
                'migration_sha256': metadata_census.MIGRATION_SHA256}
        events = []
        class Route:
            fd = 9
            c = SimpleNamespace(directory=lambda _: events.append('directory'),
                                public=lambda *a, **kw: op.encoded(body), identity=lambda info: info.marker)
            def lock(self): events.append('lock')
            def pins(self): events.append('pins')
        op.FixedRoute = Route
        good = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=0, st_gid=0, st_nlink=1, marker=1)
        changed = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=0, st_gid=0, st_nlink=1, marker=2)
        with patch.object(installer.os, 'geteuid', return_value=0), patch.object(Path, 'lstat', return_value=good):
            self.assertEqual(installer.read_baseline(Route(), op, metadata_census, expected_baseline_sha256=body['census_sha256']), body)
            self.assertEqual(events, ['lock', 'pins', 'directory', 'lock', 'pins'])
        with patch.object(installer.os, 'geteuid', return_value=0), patch.object(Path, 'lstat', return_value=good):
            with self.assertRaisesRegex(ValueError, 'independent baseline pin changed'):
                installer.read_baseline(Route(), op, metadata_census, expected_baseline_sha256='0'*64)
        with patch.object(installer.os, 'geteuid', return_value=0), patch.object(Path, 'lstat', side_effect=[good, changed]):
            with self.assertRaisesRegex(ValueError, 'changed during read'):
                installer.read_baseline(Route(), op, metadata_census, expected_baseline_sha256=body['census_sha256'])
        symlink = SimpleNamespace(st_mode=stat.S_IFLNK | 0o777, st_uid=0, st_gid=0, st_nlink=1, marker=1)
        with patch.object(installer.os, 'geteuid', return_value=0), patch.object(Path, 'lstat', return_value=symlink):
            with self.assertRaisesRegex(ValueError, 'custody changed'):
                installer.read_baseline(Route(), op, metadata_census, expected_baseline_sha256=body['census_sha256'])


    def test_receipt_transaction_rejects_unpinned_inputs(self):
        sql = (HERE / 'receipt-candidate.sql').read_bytes()
        census = (HERE / 'metadata-census.sql').read_bytes()
        with self.assertRaisesRegex(ValueError, 'migration pin changed'):
            installer.receipt_transaction(sql + b' ', census, {'receipt': None}, metadata_census)
        with self.assertRaisesRegex(ValueError, 'pre-migration baseline'):
            installer.receipt_transaction(sql, census, {'receipt': {}}, metadata_census)
        with self.assertRaises(ValueError):
            installer.receipt_transaction(sql, census + b' ', {'receipt': None}, metadata_census)


class SourceTest(unittest.TestCase):
    def test_baseline_pin_requires_independent_native_source_pin(self):
        root = Path('/fixed')
        path = root / 'reddit-oauth-baseline-pin.json'
        raw = (json.dumps({'version':1,'census_sha256':'a'*64},sort_keys=True,separators=(',',':'))+'\n').encode()
        op = SimpleNamespace(LIB=root, PINS={}, MAX_JSON=1000,
                             encoded=lambda obj:(json.dumps(obj,sort_keys=True,separators=(',',':'))+'\n').encode())
        route = SimpleNamespace(c=SimpleNamespace(public=lambda *args, **kwargs: raw))
        with self.assertRaisesRegex(ValueError, 'not in native pins'):
            installer.read_baseline_pin(route, op)
        op.PINS[path] = hashlib.sha256(raw).hexdigest()
        self.assertEqual(installer.read_baseline_pin(route, op), 'a'*64)
        op.PINS[path] = '0'*64
        with self.assertRaisesRegex(ValueError, 'source pin changed'):
            installer.read_baseline_pin(route, op)

    def test_census_is_compiled_only_after_source_pin_matches(self):
        path = Path('/fixed/metadata_census.py')
        raw = b'value = 42\n'
        op = SimpleNamespace(PINS={path: '0' * 64}, MAX_JSON=1000)
        route = SimpleNamespace(c=SimpleNamespace(public=lambda *args, **kwargs: raw))
        with self.assertRaisesRegex(ValueError, 'source pin changed'):
            installer._load_verified_census(route, op, path)
        op.PINS[path] = hashlib.sha256(raw).hexdigest()
        self.assertEqual(installer._load_verified_census(route, op, path).value, 42)


class PinPublicationTest(unittest.TestCase):
    def test_interrupted_pin_publication_recovers_or_refuses_foreign_bytes(self):
        real_fstat, real_stat = os.fstat, os.stat
        def root_info(info):
            names=('st_dev','st_ino','st_mode','st_nlink','st_size','st_mtime_ns','st_ctime_ns')
            return SimpleNamespace(**{name:getattr(info,name) for name in names},st_uid=0,st_gid=0)
        def checked_fstat(fd): return root_info(real_fstat(fd))
        def checked_stat(*args,**kwargs): return root_info(real_stat(*args,**kwargs))
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);target=root/'reddit-oauth-baseline-pin.json';pending=root/'.reddit-oauth-baseline-pin.pending'
            route=SimpleNamespace(c=SimpleNamespace(public=lambda path, **kwargs:path.read_bytes()))
            with patch.object(installer.os,'fstat',side_effect=checked_fstat), patch.object(installer.os,'stat',side_effect=checked_stat):
                installer._publish_fixed_pin(route,target,b'expected')
                self.assertEqual(target.read_bytes(),b'expected')
                installer._publish_fixed_pin(route,target,b'expected')
                target.unlink()
                pending.write_bytes(b'exp');pending.chmod(0o600)
                installer._publish_fixed_pin(route,target,b'expected')
                self.assertFalse(pending.exists())
                target.unlink();pending.write_bytes(b'expected');pending.chmod(0o600);os.link(pending,target)
                installer._publish_fixed_pin(route,target,b'expected')
                self.assertFalse(pending.exists());self.assertEqual(target.stat().st_nlink,1)
                target.unlink();pending.write_bytes(b'foreign');pending.chmod(0o600)
                with self.assertRaisesRegex(ValueError,'unrelated pending pin'):
                    installer._publish_fixed_pin(route,target,b'expected')
                self.assertFalse(target.exists());self.assertEqual(pending.read_bytes(),b'foreign')



class PinTransitionTest(unittest.TestCase):
    def test_uncertain_q_cannot_publish_pin_or_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory).resolve()
            encode=lambda obj:(json.dumps(obj,sort_keys=True,separators=(',',':'))+'\n').encode()
            pin=encode({'version':1,'census_sha256':'a'*64})
            class Route:
                fd=9
                c=SimpleNamespace(public=lambda path,**kwargs:pin if path.name.endswith('.json') else b'query')
                def lock(self): pass
                def pins(self): pass
                def q_peer(self, query): return SimpleNamespace(stdout=b'{}')
                def q_owned(self, result): return False
            op=SimpleNamespace(FixedRoute=Route,LIB=root,STATE=root,MAX_JSON=10000,encoded=encode)
            partial=SimpleNamespace(base=SimpleNamespace(QUERY=root/'query'),
                                    fresh=lambda *a,**k:(None,None,{},None))
            metadata=SimpleNamespace(compose_coherent_query=lambda *args:b'query')
            with patch.dict(sys.modules,{'physical_operator_epoch':op,'partial_recovery_closure':partial}), \
                 patch.object(installer,'__file__',str(root/'native_baseline_installer.py')), \
                 patch.object(installer.os,'geteuid',return_value=0), \
                 patch.object(installer,'_source',return_value=b'query'), \
                 patch.object(installer,'_load_verified_census',return_value=metadata), \
                 patch.object(installer,'read_baseline',return_value={'census':{},'census_sha256':'a'*64}), \
                 patch.object(installer,'_publish_fixed_pin') as publish, patch.object(installer,'_replace_fixed') as replace:
                with self.assertRaisesRegex(ValueError,'Q peer ownership uncertain'):
                    installer.publish_pin_transition(Route())
                publish.assert_not_called();replace.assert_not_called()

    def test_each_durable_publication_state_can_resume(self):
        real_fstat, real_stat = os.fstat, os.stat
        def root_info(info):
            names=('st_dev','st_ino','st_mode','st_nlink','st_size','st_mtime_ns','st_ctime_ns')
            return SimpleNamespace(**{name:getattr(info,name) for name in names},st_uid=0,st_gid=0)
        def checked_fstat(fd): return root_info(real_fstat(fd))
        def checked_stat(*args,**kwargs): return root_info(real_stat(*args,**kwargs))
        def require(condition, message):
            if not condition:
                raise ValueError(message)
        encode=lambda obj:(json.dumps(obj,sort_keys=True,separators=(',',':'))+'\n').encode()
        op=SimpleNamespace(encoded=encode)
        pin=encode({'version':1,'census_sha256':'a'*64})
        physical=b'PINS = {\n}\n';old_sha=hashlib.sha256(physical).hexdigest()
        stage=("SOURCES = {'physical_operator_epoch': '"+old_sha+"'}\n"
               "def read(path, before, raw, pin):\n        safe_source(before, bytes(raw), pin)\n").encode()
        for interrupted_after in range(4):
            with self.subTest(interrupted_after=interrupted_after), tempfile.TemporaryDirectory() as directory:
                root=Path(directory);lib=root/'lib';sbin=root/'sbin';lib.mkdir();sbin.mkdir()
                stage_path=sbin/'stage.py';physical_path=lib/'physical_operator_epoch.py';pin_path=lib/'reddit-oauth-baseline-pin.json'
                stage_path.write_bytes(stage);stage_path.chmod(0o755)
                physical_path.write_bytes(physical);physical_path.chmod(0o600)
                route=SimpleNamespace(c=SimpleNamespace(public=lambda path,**kwargs:path.read_bytes()))
                def compatible():
                    env={'LIB':lib,'hashlib':hashlib,'need':require,
                         'safe_source':lambda before,raw,pin:require(hashlib.sha256(raw).hexdigest()==pin,'pin changed')}
                    exec(compile(stage_path.read_bytes(),'<stage>','exec'),env)
                    env['read'](physical_path,None,physical_path.read_bytes(),old_sha)
                def resume(stop_after=None):
                    done=0
                    old,new,transition=installer.render_pin_transition(physical_path.read_bytes(),stage_path.read_bytes(),pin,op)
                    steps=((lambda:installer._publish_fixed_pin(route,pin_path,pin)),
                           (lambda:installer._replace_fixed(route,stage_path,stage,transition) if stage_path.read_bytes()!=transition else None),
                           (lambda:installer._replace_fixed(route,physical_path,old,new) if physical_path.read_bytes()!=new else None))
                    for step in steps:
                        if stop_after is not None and done==stop_after: return
                        step();done+=1;compatible()
                with patch.object(installer.os,'fstat',side_effect=checked_fstat),patch.object(installer.os,'stat',side_effect=checked_stat):
                    compatible();resume(interrupted_after);compatible();resume();compatible()
                    self.assertTrue(pin_path.exists());self.assertNotEqual(physical_path.read_bytes(),physical)

    def test_exact_two_image_transition_and_resume(self):
        encode=lambda obj:(json.dumps(obj,sort_keys=True,separators=(',',':'))+'\n').encode()
        op=SimpleNamespace(encoded=encode)
        physical=b'PINS = {\n}\n'
        old_sha=hashlib.sha256(physical).hexdigest()
        stage=("SOURCES = {'physical_operator_epoch': '"+old_sha+"'}\n"
               "def read(path, before, raw, pin):\n        safe_source(before, bytes(raw), pin)\n").encode()
        pin=encode({'version':1,'census_sha256':'a'*64})
        old,new,transition=installer.render_pin_transition(physical,stage,pin,op)
        self.assertEqual(old,physical)
        self.assertIn(hashlib.sha256(pin).hexdigest().encode(),new)
        self.assertIn(hashlib.sha256(new).hexdigest().encode(),transition)
        def require(condition, message):
            if not condition:
                raise ValueError(message)
        environment = {'LIB':Path('/fixed'), 'hashlib':hashlib, 'need':require,
                       'safe_source':lambda before, raw, pin:require(hashlib.sha256(raw).hexdigest()==pin, 'pin changed')}
        exec(compile(transition, '<transition>', 'exec'), environment)
        target=Path('/fixed/physical_operator_epoch.py')
        environment['read'](target, None, old, old_sha)
        environment['read'](target, None, new, old_sha)
        with self.assertRaises(ValueError):
            environment['read'](target, None, new+b' ', old_sha)
        with self.assertRaises(ValueError):
            environment['read'](Path('/fixed/other.py'), None, new, old_sha)
        self.assertEqual(installer.render_pin_transition(old,transition,pin,op),(old,new,transition))
        self.assertEqual(installer.render_pin_transition(new,transition,pin,op),(old,new,transition))
        with self.assertRaisesRegex(ValueError, 'predecessor changed'):
            installer.render_pin_transition(physical+b' ',stage,pin,op)
        with self.assertRaisesRegex(ValueError, 'installed pin differs'):
            installer.render_pin_transition(new,transition,encode({'version':1,'census_sha256':'b'*64}),op)
        with self.assertRaises(ValueError):
            installer.render_pin_transition(physical,stage,encode({'version':True,'census_sha256':'a'*64}),op)



class MigrationTest(unittest.TestCase):
    def test_native_apply_requires_closure_before_one_peer_transaction(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            events = []
            class Route:
                fd = 9
                def __init__(self): self.migrated = False
                def lock(self): events.append('lock')
                def pins(self): events.append('pins')
                def peer(self, sql, *, mutate):
                    events.append('peer')
                    self.migrated = True
                    assert mutate and sql.startswith('BEGIN;')
                    assert 'DO $baseline_cas$' in sql and 'CREATE ROLE social_monitor_oauth_receipt_owner' in sql
                    return ''
            op = SimpleNamespace(FixedRoute=Route, LIB=root)
            def fresh(route, **kwargs):
                events.append('fresh')
                route._reddit_oauth_census = {'receipt': {} if route.migrated else None}
            partial = SimpleNamespace(fresh=fresh)
            retained = {'census': {'version': 1, 'receipt': None}, 'census_sha256': 'a' * 64}
            sources = {'native_baseline_installer.py': b'source',
                       'metadata-census.sql': (HERE / 'metadata-census.sql').read_bytes(),
                       'receipt-candidate.sql': (HERE / 'receipt-candidate.sql').read_bytes()}
            with patch.dict(sys.modules, {'physical_operator_epoch': op, 'partial_recovery_closure': partial}), \
                 patch.object(installer, '__file__', str(root / 'native_baseline_installer.py')), \
                 patch.object(installer.os, 'geteuid', return_value=0), \
                 patch.object(installer, '_source', side_effect=lambda r, o, path: sources[path.name]), \
                 patch.object(installer, '_load_verified_census', return_value=metadata_census), \
                 patch.object(installer, 'read_baseline_pin', return_value=retained['census_sha256']), \
                 patch.object(installer, 'read_baseline', return_value=retained):
                result = installer.apply_receipt(Route())
                self.assertEqual(result['baseline_sha256'], retained['census_sha256'])
                self.assertEqual(events, ['lock', 'pins', 'fresh', 'lock', 'pins', 'peer', 'fresh', 'lock', 'pins'])
                events.clear()
                already_committed = Route(); already_committed.migrated = True
                result = installer.apply_receipt(already_committed)
                self.assertEqual(result['status'], 'RECEIPT_COMMITTED_NATIVE_CLOSED')
                self.assertNotIn('peer', events)
                events.clear()
                interrupted = Route()
                def lost_reply(*args, **kwargs):
                    interrupted.migrated = True
                    events.append('peer')
                    raise ValueError('transport uncertain')
                with patch.object(interrupted, 'peer', side_effect=lost_reply):
                    with self.assertRaisesRegex(ValueError, 'transport uncertain'):
                        installer.apply_receipt(interrupted)
                events.clear()
                self.assertEqual(installer.apply_receipt(interrupted)['status'], 'RECEIPT_COMMITTED_NATIVE_CLOSED')
                self.assertNotIn('peer', events)
                events.clear()
                with patch.object(partial, 'fresh', side_effect=ValueError('closure changed')):
                    with self.assertRaisesRegex(ValueError, 'closure changed'):
                        installer.apply_receipt(Route())
                self.assertNotIn('peer', events)



class CaptureTest(unittest.TestCase):
    def test_interrupted_capture_resumes_only_after_fresh_q_matches(self):
        real_fstat,real_stat=os.fstat,os.stat
        def root_info(info):
            names=('st_dev','st_ino','st_mode','st_nlink','st_size','st_mtime_ns','st_ctime_ns')
            return SimpleNamespace(**{name:getattr(info,name) for name in names},st_uid=0,st_gid=0)
        def checked_fstat(fd): return root_info(real_fstat(fd))
        def checked_stat(*args,**kwargs): return root_info(real_stat(*args,**kwargs))
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory).resolve();query=root/'query.sql'
            encode=lambda obj:(json.dumps(obj,sort_keys=True,separators=(',',':'))+'\n').encode()
            before={'version':1,'server_major':18,'database':'fixture','database_oid':123,
                    'system_identifier':'fixture-system','session_user':'postgres',
                    'roles':[{'oid':42,'name':'social_monitor_collection_v2','login':False,
                              'valid_until':'2019-01-01 00:00:00+00','super':False}],
                    'memberships':[],'definers':[],'triggers':[],'receipt':None}
            after=json.loads(json.dumps(before));after['roles'][0]['valid_until']='2020-01-01 00:00:00+00'
            retained={'version':1,'census':before,'census_sha256':metadata_census._digest(before),
                      'q_sha256':metadata_census.Q_QUERY_SHA256,'census_sql_sha256':metadata_census.CENSUS_SQL_SHA256,
                      'migration_sha256':metadata_census.MIGRATION_SHA256}
            raw=encode(retained);baseline_file=root/'reddit-oauth-baseline.json'
            baseline_file.write_bytes(raw);baseline_file.chmod(0o600)
            pending=root/'.reddit-oauth-baseline.json.pending';os.link(baseline_file,pending)
            identity={'database':'fixture','database_oid':123,'system_identifier':'fixture-system'}
            window={'collector_oid':42,'collector_valid_until':'2020-01-01 00:00:00+00','now_epoch':1893456000}
            class Route:
                fd=9
                c=SimpleNamespace(directory=lambda path:None,public=lambda path,**kwargs:b'query' if path==query else path.read_bytes(),
                                  identity=lambda info:(info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns))
                def lock(self): pass
                def pins(self): pass
                def q_peer(self, value):return SimpleNamespace(stdout=encode({'identity':identity,'receipt_census':after}))
                def q_owned(self, result):return True
            op=SimpleNamespace(FixedRoute=Route,LIB=root,STATE=root,MAX_JSON=100000,encoded=encode)
            partial=SimpleNamespace(base=SimpleNamespace(QUERY=query,projection=SimpleNamespace(_parse_capture=lambda raw:json.loads(raw))),
                fresh=lambda *args,**kwargs:(None,None,window,None),_admission_metadata=lambda *args:None)
            with patch.dict(sys.modules,{'physical_operator_epoch':op,'partial_recovery_closure':partial}), \
                 patch.object(installer,'__file__',str(root/'native_baseline_installer.py')), \
                 patch.object(installer.os,'geteuid',return_value=0),patch.object(installer.os,'getegid',return_value=0), \
                 patch.object(installer.os,'fstat',side_effect=checked_fstat),patch.object(installer.os,'stat',side_effect=checked_stat), \
                 patch.object(installer,'_source',return_value=b'query'), \
                 patch.object(installer,'_load_verified_census',return_value=metadata_census), \
                 patch.object(metadata_census,'compose_coherent_query',return_value=b'query'):
                self.assertEqual(installer.install_baseline(Route()),retained['census_sha256'])
                self.assertEqual(baseline_file.read_bytes(),raw);self.assertFalse(pending.exists())
                pin=root/'reddit-oauth-baseline-pin.candidate.json';saved_pin=pin.read_bytes()
                after['roles'][0]['super']=True
                with self.assertRaisesRegex(ValueError,'unmigrated catalog changed'):
                    installer.install_baseline(Route())
                self.assertEqual(baseline_file.read_bytes(),raw);self.assertEqual(pin.read_bytes(),saved_pin)

    def test_lock_q_ownership_and_pins_gate_publication(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            raw = b'pinned source'
            names = ('native_baseline_installer.py', 'metadata_census.py', 'metadata-census.sql')
            events = []
            baseline = {'version': 1, 'server_major': 18, 'database': 'test', 'database_oid': 1,
                        'system_identifier': '1', 'session_user': 'postgres', 'roles': [],
                        'memberships': [], 'definers': [], 'triggers': [], 'receipt': None}
            class Route:
                fd = 9
                c = SimpleNamespace(public=lambda *a, **k: raw, directory=lambda _: None)
                def lock(self): events.append('lock')
                def pins(self): events.append('pins')
                def q_peer(self, _):
                    events.append('q')
                    return SimpleNamespace(stdout=json.dumps({'receipt_census': baseline}).encode())
                def q_owned(self, _): return self.owned
            r = Route()
            r.owned = True
            op = SimpleNamespace(FixedRoute=Route, LIB=root, STATE=root, MAX_JSON=100000,
                                 PINS={root / n: hashlib.sha256(raw).hexdigest() for n in names},
                                 encoded=lambda obj: (json.dumps(obj, sort_keys=True) + '\n').encode())
            partial = SimpleNamespace(base=SimpleNamespace(QUERY=root / 'query',
                projection=SimpleNamespace(_parse_capture=lambda _: {})),
                fresh=lambda *_args, **_kwargs: (events.append('fresh'), None, {}, None),
                _admission_metadata=lambda *_: events.append('metadata'))
            def publish(_, payload, *, name='reddit-oauth-baseline.json'):
                if name == 'reddit-oauth-baseline-pin.candidate.json':
                    events.append('publish_pin')
                    self.assertEqual(json.loads(payload), {'version':1, 'census_sha256':metadata_census._digest(baseline)})
                else:
                    events.append('publish')
                    self.assertEqual(json.loads(payload)['census'], baseline)
            with patch.dict(sys.modules, {'physical_operator_epoch': op, 'partial_recovery_closure': partial}), \
                 patch.object(installer, '__file__', str(root / names[0])), \
                 patch.object(installer, '_load_verified_census', return_value=metadata_census), \
                 patch.object(metadata_census, 'compose_coherent_query', return_value=b'query'), \
                 patch.object(installer.os, 'geteuid', return_value=0), \
                 patch.object(installer.os, 'fstat', return_value=SimpleNamespace(st_uid=0, st_gid=0, st_mode=0o700)), \
                 patch.object(installer, '_publish', side_effect=publish), \
                 patch.object(installer, 'read_baseline', side_effect=lambda *_, **kwargs: {'census_sha256': metadata_census._digest(baseline)}):
                installer.install_baseline(r)
                self.assertEqual(events, ['lock', 'pins', 'fresh', 'lock', 'q', 'metadata',
                                          'fresh', 'lock', 'pins', 'lock', 'publish', 'lock', 'pins', 'publish_pin'])
                events.clear()
                r.owned = False
                with self.assertRaisesRegex(ValueError, 'ownership uncertain'):
                    installer.install_baseline(r)
                self.assertNotIn('publish', events)
                events.clear()
                r.owned = True
                baseline['receipt'] = {}
                with self.assertRaisesRegex(ValueError, 'pre-migration census required'):
                    installer.install_baseline(r)
                self.assertNotIn('publish', events)
                baseline['receipt'] = None
                events.clear()
                op.PINS[root / names[2]] = '0' * 64
                with self.assertRaisesRegex(ValueError, 'source pin changed'):
                    installer.install_baseline(r)
                self.assertNotIn('q', events)
                self.assertNotIn('publish', events)


if __name__ == '__main__':
    unittest.main()
