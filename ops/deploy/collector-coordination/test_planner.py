"""Optional actual captured-source checks; never collect, deploy or call providers."""
import os
import json
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest

import planner
from policy import Refusal

HERE=Path(__file__).resolve().parent
ROOTS=[Path(p) for p in os.environ.get('COLLECTOR_NATIVE_CAPTURE_ROOTS','').split(os.pathsep) if p]


@unittest.skipUnless(ROOTS,'explicit private captured public-source inventory required')
class ActualSourcePlannerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.inputs={}
        for name in planner.PINS:
            matches=[r/name.lstrip('/') for r in ROOTS if (r/name.lstrip('/')).is_file()]
            assert len(matches)==1
            cls.inputs[name]=matches[0].read_bytes()
        cls.sources={name:(HERE/name).read_bytes() for name in
                     [*(n+'.py' for n in planner.MODULES),'native_guard.py','coordinator-hook.sh']}
        cls.output=planner.transform(cls.inputs,cls.sources)

    def test_exact_router_and_all_native_shell_outputs_parse(self):
        with tempfile.TemporaryDirectory(prefix='TEST-source-plan-',dir=HERE) as tmp:
            for path,raw in self.output.items():
                if path.endswith('.sh') or path==planner.ROUTER:
                    target=Path(tmp)/Path(path).name;target.write_bytes(raw)
                    result=subprocess.run(['/bin/bash','-n',str(target)],capture_output=True)
                    self.assertEqual(result.returncode,0,Path(path).name)

    def test_native_open_checks_are_additive_at_both_original_checkpoints(self):
        before=self.inputs[planner.PROFILE].decode();after=self.output[planner.PROFILE].decode()
        addition=('    import current_collector_coordination_admission as coordination\n'
                  '    coordination.open_claim(r, path, original, attempt_id, until)\n')
        self.assertEqual(after.count(addition),2)
        self.assertEqual(after.replace(addition,''),before)

    def test_full_pin_closure_uses_actual_outputs_and_retains_old_lineage(self):
        physical=self.output[planner.PHYSICAL].decode();stage=self.output[planner.STAGE].decode()
        for path in (planner.ROUTER,planner.TG,planner.PROFILE,planner.LINEAGE):
            self.assertIn(planner.digest(self.output[path]),physical)
        self.assertIn(planner.digest(self.output[planner.PHYSICAL]),stage)
        self.assertIn(planner.select_profile(self.inputs)[planner.ROUTER],
                      self.output[planner.LINEAGE].decode())
        for name in planner.NATIVE.values():
            pin=planner.digest(self.output[planner.GUARD+name+'.py'])
            self.assertIn(pin,physical);self.assertIn(pin,stage)

    def test_scheduled_entrypoints_enqueue_before_lock_or_extra_skip(self):
        router=self.output[planner.ROUTER].decode();tg=self.output[planner.TG].decode()
        extra=self.output[planner.EXTRA].decode()
        router_tokens = (
            'coordination_enqueue "$coordination_source"', 'acquire_lock "$mode" "$@"',
            'if [[ $mode == current-slot ]]; then\n  [[ $(date',
            'prewrite_receipt=$(/usr/local/sbin/social-monitor-posts-prewrite-backup)',
            'coordination_claim main',
        )
        for text, tokens in ((router, router_tokens),
                             (extra, ('coordination_command enqueue-extra', 'for channel in')),
                             (tg, ('coordination_bind "$telegram_channel"', '"$fence" open-attempt'))):
            for token in tokens:
                self.assertIn(token, text)
        self.assertLess(router.index('coordination_enqueue "$coordination_source"'),router.index('acquire_lock "$mode" "$@"'))
        self.assertLess(router.index('prewrite_receipt=$(/usr/local/sbin/social-monitor-posts-prewrite-backup)',
                                     router.index('if [[ $mode == current-slot ]]; then\n  [[ $(date')),
                        router.index('coordination_claim main'))
        self.assertLess(extra.index('coordination_command enqueue-extra'),extra.index('for channel in'))
        self.assertLess(tg.index('coordination_bind "$telegram_channel"'),tg.index('"$fence" open-attempt'))

    def test_cli_manifest_preserves_native_permissions_and_executable_stage(self):
        with tempfile.TemporaryDirectory(prefix='TEST-native-modes-',dir=HERE) as tmp:
            output=Path(tmp)/'review'
            command=[sys.executable,str(HERE/'planner.py'),'--output',str(output)]
            for root in ROOTS:command.extend(('--capture',str(root)))
            result=subprocess.run(command,capture_output=True)
            self.assertEqual(result.returncode,0,result.stderr.decode())
            manifest=json.loads((output/'manifest.json').read_text())
            modes={row['path']:row['mode'] for row in manifest['changes']}
            self.assertEqual({path:modes[path] for path in self.inputs},{
                planner.ROUTER:'0755',planner.TG:'0644',planner.EXTRA:'0755',
                planner.PROFILE:'0600',planner.PHYSICAL:'0644',
                planner.LINEAGE:'0600',planner.STAGE:'0755'})
            for path in set(modes)-set(self.inputs):self.assertEqual(modes[path],'0644')

    def test_old_and_m697_source_profiles_cannot_be_mixed(self):
        selected=planner.select_profile(self.inputs)
        other=next(pins for pins in planner.PROFILES if pins!=selected)
        changed=dict(self.inputs)
        # No raw source reconstruction: change one digest while keeping every
        # other actual captured file pinned to the selected closed profile.
        from unittest.mock import patch
        real_digest=planner.digest
        router=self.inputs[planner.ROUTER]
        def mixed_digest(raw):
            return other[planner.ROUTER] if raw==router else real_digest(raw)
        with patch.object(planner,'digest',mixed_digest):
            with self.assertRaises(Refusal):planner.select_profile(changed)

    def test_any_captured_source_drift_refuses_without_output(self):
        for changed in ({k:v for k,v in self.inputs.items() if k!=planner.ROUTER},
                        {**self.inputs,'/unexpected-source.py':b''}):
            with self.assertRaises(Refusal):planner.transform(changed,self.sources)
        for path in self.inputs:
            changed=dict(self.inputs);changed[path]+=b'\n'
            with self.assertRaises(Refusal):planner.transform(changed,self.sources)
