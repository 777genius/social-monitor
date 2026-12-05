"""Owned pre-effect fragment recovery; external host observations are synthetic."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from admission import Refusal, append_basic, transform
from bootstrap import retarget
from install import FILES, digest
import recover
from test_admission import FIXTURE
from test_install import bootstrap_fixture


class SourceRecoveryTests(unittest.TestCase):
    def exercise(self, fault=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); output = root / 'result'; output.mkdir()
            old = {'config': FIXTURE, 'basic': b'existing:opaque-synthetic-hash\n'}
            old['entrypoint'] = bootstrap_fixture(digest(old['basic']))
            new = {'config': transform(old['config']), 'basic': append_basic(old['basic'], 'new_test_user',
                   b'new_test_user:$2y$12$' + b'.' * 53 + b'\n')}
            new['entrypoint'] = retarget(old['entrypoint'], digest(old['basic']), digest(new['basic']),
                                         digest(old['config']), digest(new['config']))
            fragments = {'config': new['config'][:39], 'basic': old['basic'], 'entrypoint': old['entrypoint']}
            if fault == 'unrelated': fragments['config'] = b'unrelated-root-owned-content'
            for name, (before, after) in FILES.items():
                (output / before).write_bytes(old[name]); (output / after).write_bytes(new[name])
                (root / name).write_bytes(fragments[name])
            (root / 'lock').write_bytes(b'')
            if fault != 'missing-intent':
                (output / 'prepare-intent.json').write_text(json.dumps({'status':'write-candidate-sources-before-nginx-validation'}))
            if fault in ('activate-intent.json','restore-intent.json','restore-prepare-intent.json'):
                (output / fault).write_text('{}')
            manifest = {'username':'new_test_user','container':'fixture','frontend':{'id':'before'},
                        **{name:{'path':str(root/name),'sha256':digest(old[name])} for name in FILES},
                        'lock':{'path':str(root/'lock')}}
            def open_fixture(spec):return os.open(spec['path'],os.O_RDWR),Path(spec['path']).read_bytes()
            def baseline(actual, expected, same_process):
                if actual != expected:raise Refusal('frontend-process-changed')
            original_ids = {name:(root/name).stat().st_ino for name in FILES}
            with patch.object(recover,'check_target'),patch.object(recover,'private_ancestry'), \
                    patch.object(recover,'private_bytes',side_effect=Path.read_bytes), \
                    patch.object(recover,'open_pinned',side_effect=open_fixture), \
                    patch.object(recover,'open_source_fragment',side_effect=open_fixture), \
                    patch.object(recover,'recheck_names'),patch.object(recover,'run') as command, \
                    patch.object(recover,'check_runtime',return_value={'id':'changed' if fault=='frontend' else 'before'}), \
                    patch.object(recover.frontend,'check_baseline',side_effect=baseline), \
                    patch.object(recover,'check_active_basic',side_effect=Refusal('active-basic-source-diverged') if fault=='active' else None), \
                    patch.object(recover.frontend,'force_once') as force:
                if fault:
                    with self.assertRaises((Refusal,FileNotFoundError)):
                        recover.restore_pre_effect_sources(manifest,output)
                    for name in FILES:self.assertEqual((root/name).read_bytes(),fragments[name])
                    command.assert_not_called()
                    self.assertFalse((output/'source-restore-intent.json').exists())
                else:
                    result=recover.restore_pre_effect_sources(manifest,output)
                    self.assertIn('no-availability-effect',result['status'])
                    for name in FILES:
                        self.assertEqual((root/name).read_bytes(),old[name])
                        self.assertEqual((root/name).stat().st_ino,original_ids[name])
                        self.assertEqual((output/('interrupted-source.'+name)).read_bytes(),fragments[name])
                    self.assertTrue((output/'source-restore-receipt.json').exists())
                    command.assert_called_once_with(['docker','exec','fixture','nginx','-t'])
                    with self.assertRaises(Refusal):recover.restore_pre_effect_sources(manifest,output)
                    self.assertEqual(command.call_count,1)
                force.assert_not_called()

    def test_owned_partial_candidate_restores_sources_only_and_preserves_fragments(self):self.exercise()
    def test_missing_prepare_intent_refuses_without_writes(self):self.exercise('missing-intent')
    def test_unrelated_bytes_refuse_without_writes(self):self.exercise('unrelated')
    def test_changed_frontend_refuses_without_writes(self):self.exercise('frontend')
    def test_changed_active_credentials_refuse_without_writes(self):self.exercise('active')
    def test_any_availability_or_restore_preparation_intent_refuses(self):
        for name in ('activate-intent.json','restore-intent.json','restore-prepare-intent.json'):
            with self.subTest(name=name):self.exercise(name)


class SourceFragmentCustodyTests(unittest.TestCase):
    def test_custody_checks_same_inode_no_links_and_nonblocking_special_files(self):
        from types import SimpleNamespace
        import stat
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); path = root / 'source'; path.write_bytes(b'partial')
            path.chmod(0o600); original = os.fstat
            def root_metadata(fd):
                info = original(fd)
                return SimpleNamespace(st_mode=info.st_mode,st_uid=0,st_nlink=info.st_nlink,
                                       st_dev=info.st_dev,st_ino=info.st_ino)
            info = path.stat(); spec = {'path':str(path),'mode':0o600,'identity':[info.st_dev,info.st_ino]}
            with patch.object(recover,'private_ancestry'),patch.object(recover.os,'fstat',side_effect=root_metadata):
                fd,data = recover.open_source_fragment(spec)
                self.assertEqual(data,b'partial');os.close(fd)
                with self.assertRaises(Refusal):recover.open_source_fragment(dict(spec,identity=[0,0]))
                linked = root / 'linked';os.link(path,linked)
                with self.assertRaises(Refusal):recover.open_source_fragment(spec)
                linked.unlink()
                alias = root / 'alias';alias.symlink_to(path)
                with self.assertRaises(OSError):recover.open_source_fragment(dict(spec,path=str(alias)))
                pipe = root / 'fifo';os.mkfifo(pipe,0o600);meta = pipe.stat()
                with self.assertRaises(Refusal):recover.open_source_fragment(dict(spec,path=str(pipe),identity=[meta.st_dev,meta.st_ino]))


class RestorePreparationTests(unittest.TestCase):
    def test_only_exact_completed_compensation_allows_an_audited_explicit_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            output=Path(directory);current={'config':b'candidate'};observed={'id':'same'};active={'sha256':'retained'}
            with patch.object(recover,'private_bytes',side_effect=Path.read_bytes):
                first=recover.restore_preparation(output,current,observed,active)
                original=(output/(first+'-intent.json')).read_bytes()
                with self.assertRaisesRegex(Refusal,'not-compensated'):
                    recover.restore_preparation(output,current,observed,active)
                proof={'intentSha256':digest(original),'sources':recover.source_hashes(current),'frontend':observed,
                       'activeBasic':active,'status':'compensation-completed-no-availability-effect'}
                for field,value in [('intentSha256','foreign'),('sources',{}),('frontend',{'id':'changed'}),('activeBasic',{})]:
                    (output/(first+'-compensated.json')).write_text(json.dumps(dict(proof,**{field:value})))
                    with self.assertRaisesRegex(Refusal,'not-compensated'):
                        recover.restore_preparation(output,current,observed,active)
                    self.assertFalse((output/'restore-prepare-2-intent.json').exists())
                (output/(first+'-compensated.json')).write_text(json.dumps(proof))
                self.assertEqual(recover.restore_preparation(output,current,observed,active),'restore-prepare-2')
                self.assertEqual((output/(first+'-intent.json')).read_bytes(),original)
