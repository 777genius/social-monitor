"""Execute only the sourced shell protocol with a synthetic command function."""
from pathlib import Path
import subprocess
import unittest

HOOK=Path(__file__).with_name('coordinator-hook.sh')


class HookReviewTests(unittest.TestCase):
    def run_hook(self, code):
        script='source "$1"\n' + '''
coordination_command() {
  case $1 in
    claim) [[ ${fail_claim:-0} == 0 ]] || return 75; printf '%064d\\n' 1;;
    intent) return "${fail_intent:-0}";;
    bind) binds=$((binds+1)); return "${fail_bind:-0}";;
    finish) finishes=$((finishes+1));;
  esac
}
binds=0 finishes=0 id=TEST-attempt artifact=TEST-artifact
unopened_sha=$(printf '%064d' 2)
''' + code
        result=subprocess.run(['bash','-eu','-o','pipefail','-c',script,'TEST',str(HOOK)],capture_output=True,text=True)
        self.assertEqual(result.returncode,0,result.stderr)

    def test_order_source_attempt_and_no_finish_replay(self):
        self.run_hook('''
if coordination_bind main; then exit 1; fi
coordination_claim main
if coordination_bind tldrtech; then exit 2; fi
coordination_bind main
id=OTHER
if coordination_finish; then exit 3; fi
id=TEST-attempt
coordination_finish
if coordination_finish; then exit 4; fi
[[ $binds == 1 && $finishes == 1 ]]
''')

    def test_failed_claim_intent_or_bind_cannot_reuse_ticket(self):
        self.run_hook('''
coordination_claim main
fail_claim=75
if coordination_claim main; then exit 1; fi
if coordination_bind main; then exit 2; fi
fail_claim=0 fail_intent=75
if coordination_claim main; then exit 3; fi
if coordination_bind main; then exit 4; fi
fail_intent=0
coordination_claim main
fail_bind=75
if coordination_bind main; then exit 5; fi
if coordination_bind main; then exit 6; fi
if coordination_finish; then exit 7; fi
[[ $binds == 1 && $finishes == 0 ]]
''')

    def test_missing_started_hash_cannot_bind(self):
        self.run_hook('''
coordination_claim main
unset unopened_sha
if coordination_bind main; then exit 1; fi
[[ $binds == 0 ]]
''')
