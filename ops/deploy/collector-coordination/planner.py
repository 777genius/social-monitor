"""Offline exact-preimage patch closure. Writes only a fresh review directory."""
import argparse
import ast
import hashlib
import json
import os
from pathlib import Path

from policy import need

ROUTER='/usr/local/sbin/social-monitor-posts-once'
TG='/usr/local/lib/social-monitor/telegram-channel/telegram-channel-mode.sh'
EXTRA='/var/lib/platform/social-monitor/tg-extra/run-channels.sh'
GUARD='/usr/local/lib/social-monitor/current-source-guard/'
PROFILE=GUARD+'current_profile_admission.py'
PHYSICAL=GUARD+'physical_operator_epoch.py'
LINEAGE=GUARD+'current_admission_sources.py'
STAGE='/usr/local/sbin/social-monitor-posts-current-authority-stage'
LIB='/usr/local/lib/social-monitor/collector-coordination/'
PINS={ROUTER:'98b712fce8aa2eee036e9e0d2c0a96204436293a6f9c7bc0edb86a73372f0d1b',
      TG:'fc15d1bb130b148385523a490e4a92366313f00a9fa500d9d84d65cd6dc72d1e',
      EXTRA:'dbfaa74f024d81e4b7415d4c99b92f3adcbdf5f328533659b526582d0051e238',
      PROFILE:'de92bb63e821c6eeab8366d579ec10c33374a1d4c5fc0d5a0f5f48099ff7b973',
      PHYSICAL:'72254a1b540247125a79026a3f407121bf0bc7edd477abba3a2da1a3e3fca281',
      LINEAGE:'a1956073ea045631e1e5613b895f21a8c397e2993102525b09a5fa8cf256ae4b',
      STAGE:'5c3bfc0db66a0688bab10ed3ff6c61cdc5b49cb68f445ebc1c11c12a8e16568e'}
M697_PINS={**PINS,
    ROUTER:'5bdfef1620814db1e19a1f460fbe706f68e3b51210a55e540f2222ee9809c0f0',
    PROFILE:'6af59e3eb83909018f11aefbf28f23236025ba48f8ddf9ae7a5c299308ad85b6',
    PHYSICAL:'aa3559735a071d4908ee6c2dbad23cdfa54df56fcbd699826cce3a83a0b74e53',
    STAGE:'4af127256b659c26255621c206ea2150ee2b4cc52fc450b8b2c7c279b8060b34'}
# Whole observed source profiles only: individual old/new files cannot be mixed.
PROFILES=(PINS,M697_PINS)
NATIVE_MODES={ROUTER:'0755',TG:'0644',EXTRA:'0755',PROFILE:'0600',
              PHYSICAL:'0644',LINEAGE:'0600',STAGE:'0755'}
MODULES=('policy','budget','binding','executor','ledger','records','terminal_evidence','closure','coordinator')
NATIVE={'policy':'current_collector_coordination_policy','budget':'current_collector_coordination_budget',
        'terminal_evidence':'current_collector_coordination_terminal_evidence',
        'executor':'current_collector_coordination_executor','native_guard':'current_collector_coordination_admission'}


def digest(raw):return hashlib.sha256(raw).hexdigest()


def once(raw,old,new):
    need(raw.count(old)==1,'exact-patch-anchor');return raw.replace(old,new,1)


def select_profile(inputs):
    need(set(inputs)==set(PINS),'native-preimage-drift')
    actual={name:digest(inputs[name]) for name in PINS}
    matches=[pins for pins in PROFILES if actual==pins]
    need(len(matches)==1,'native-preimage-drift')
    return matches[0]


def transform(inputs,sources):
    pins=select_profile(inputs)
    result={name:raw.decode() for name,raw in inputs.items()}
    additions={LIB+name+'.py':sources[name+'.py'] for name in MODULES}
    native={}
    for name,target in NATIVE.items():
        raw=sources[name+'.py'].decode()
        for dependency,replacement in NATIVE.items():raw=raw.replace('from '+dependency+' import ','from '+replacement+' import ')
        native[target]=raw.encode();additions[GUARD+target+'.py']=raw.encode()
    checks=['coordination_source_pins() {','  local path expected']
    checks+=['  while read -r expected path; do',
             '    [[ -f $path && ! -L $path && $(stat -c \'%u:%g:%a:%h\' "$path") == 0:0:644:1 &&',
             '       $(sha256sum "$path" | cut -d\' \' -f1) == "$expected" ]] || return 78',
             '  done <<\'COLLECTOR_COORDINATION_SOURCE_PINS\'']
    checks += [digest(raw)+' '+path for path,raw in sorted(additions.items()) if path.startswith(LIB)]
    checks+=['COLLECTOR_COORDINATION_SOURCE_PINS','}']
    hook=('\n'.join(checks)+'\n').encode()+sources['coordinator-hook.sh']
    additions[LIB+'coordinator-hook.sh']=hook
    load=(f'  coordination_hook={LIB}coordinator-hook.sh\n'
          '  [[ -f $coordination_hook && ! -L $coordination_hook && $(stat -c \'%u:%g:%a:%h\' "$coordination_hook") == 0:0:644:1 &&\n'
          f'     $(sha256sum "$coordination_hook" | cut -d\' \' -f1) == {digest(hook)} ]] || exit 78\n'
          '  source "$coordination_hook" || exit 78\n')
    enqueue=('if [[ $mode == current-slot || $mode == telegram-channel ]]; then\n'+load+
             '  coordination_source=main\n  [[ $mode != telegram-channel ]] || coordination_source=$telegram_channel\n'
             '  coordination_enqueue "$coordination_source" || exit 78\nfi\n')
    result[ROUTER]=once(result[ROUTER],'acquire_lock "$mode" "$@" || posts_preclaim_refuse 617 LOCK',
                       enqueue+'acquire_lock "$mode" "$@" || posts_preclaim_refuse 617 LOCK\n'
                       'if [[ $mode == current-slot || $mode == telegram-channel ]]; then\n'
                       '  coordination_command observe || exit 75\nfi')
    result[ROUTER]=once(result[ROUTER],"  printf 'POSTS_PRECLAIM_REFUSED phase=%s original_line=%s prior=%s\\n'",
                       '  if [[ ${coordination_source:-} ]]; then\n'
                       '    local coordination_reason=native-unknown\n'
                       '    coordination_command defer --source "$coordination_source" --reason "$coordination_reason" >/dev/null || true\n'
                       '  fi\n'+"  printf 'POSTS_PRECLAIM_REFUSED phase=%s original_line=%s prior=%s\\n'")
    result[ROUTER]=once(result[ROUTER],'unset history_preclaim_active\n',
                       'unset history_preclaim_active\n'
                       'if [[ $mode == current-slot || $mode == telegram-channel ]]; then\n'
                       '  coordination_command reconcile || exit 75\nfi\n')
    # Mode preparation and prior-history admission remain before claim/intent.
    result[ROUTER]=once(result[ROUTER],'fi\nrevoke_role || exit 78\nuuid=',
                       'fi\n[[ $mode != current-slot ]] || coordination_claim main || exit 75\nrevoke_role || exit 78\nuuid=')
    result[ROUTER]=once(result[ROUTER],'unopened_sha=$(sha256sum "$record/state" | cut -d\' \' -f1)',
                       'unopened_sha=$(sha256sum "$record/state" | cut -d\' \' -f1)\n'
                       '[[ $mode != current-slot ]] || coordination_bind main || exit 78')
    result[ROUTER]=once(result[ROUTER],'  echo "posts-only mode=$mode date=$day status=$state_name',
                       '  if [[ $mode == current-slot && ${coordination_ticket:-} ]]; then\n'
                       '    coordination_finish || rc=1\n  fi\n  echo "posts-only mode=$mode date=$day status=$state_name')
    result[TG]=once(result[TG],'  revoke_role || exit 78\n  started=',
                   '  coordination_claim "$telegram_channel" || exit 75\n  revoke_role || exit 78\n  started=')
    result[TG]=once(result[TG],'  collector_rc=125\n  collector_quiesced=0',
                   '  coordination_bind "$telegram_channel" || exit 78\n  collector_rc=125\n  collector_quiesced=0')
    result[TG]=once(result[TG],"  printf 'telegram-channel channel=%s status=%s exit=%s\\n'",
                   '  coordination_finish || rc=1\n'+"  printf 'telegram-channel channel=%s status=%s exit=%s\\n'")
    result[EXTRA]=once(result[EXTRA],'result=0\n','result=0\n'+load+
                       'coordination_command enqueue-extra >/dev/null || exit 78\n')
    result[EXTRA]=once(result[EXTRA],'    [[ $result != 0 ]] || result=75\n',
                      '    coordination_command defer --source "$channel" --reason main-window >/dev/null || exit 78\n'
                      '    [[ $result != 0 ]] || result=75\n')
    import_hook=('    import current_collector_coordination_admission as coordination\n'
                 '    coordination.open_claim(r, path, original, attempt_id, until)\n')
    anchor='    telegram.open_claim(r, path, original, attempt_id)\n'
    need(result[PROFILE].count(anchor)==2,'both-native-open-checkpoints')
    result[PROFILE]=result[PROFILE].replace(anchor,anchor+import_hook)
    previous="COORDINATION_PREVIOUS_OWNER_PAIR = {'router': '"+pins[ROUTER]+"', 'fence': 'a1c49b8fe3e3daf4de49be4ca9d8dcae6beaa3f202b87a03343680f25960b8f2'}\n\n"
    result[LINEAGE]=once(result[LINEAGE],'def sources(c, data):',previous+'def sources(c, data):')
    result[LINEAGE]=once(result[LINEAGE],'pair == HISTORICAL or pair == REDDIT_LANE2_PREVIOUS_PAIR',
                         'pair == HISTORICAL or pair == COORDINATION_PREVIOUS_OWNER_PAIR or pair == REDDIT_LANE2_PREVIOUS_PAIR')
    for path in (ROUTER,PHYSICAL):result[path]=result[path].replace(pins[TG],digest(result[TG].encode()))
    for path in (ROUTER,PROFILE,LINEAGE):
        if path!=ROUTER:
            old=digest(inputs[path]);new=digest(result[path].encode())
            result[PHYSICAL]=result[PHYSICAL].replace(old,new)
            result[STAGE]=result[STAGE].replace(old,new)
    result[PHYSICAL]=once(result[PHYSICAL],pins[ROUTER],digest(result[ROUTER].encode()))
    pinlines=''.join(f"    LIB / '{name}.py': '{digest(raw)}',\n" for name,raw in sorted(native.items()))
    result[PHYSICAL]=once(result[PHYSICAL],'PINS = {\n','PINS = {\n'+pinlines)
    stagepins=''.join(f"    '{name}': '{digest(raw)}',\n" for name,raw in sorted(native.items()))
    result[STAGE]=once(result[STAGE],'SOURCES = {\n','SOURCES = {\n'+stagepins)
    result[STAGE]=once(result[STAGE],pins[PHYSICAL],digest(result[PHYSICAL].encode()))
    output={**{path:raw.encode() for path,raw in result.items()},**additions}
    for path,raw in output.items():
        if path.endswith('.py') or path==STAGE:ast.parse(raw,filename=path)
        need(len(raw.splitlines())<=1000 or path==PHYSICAL,'source-line-cap')
    return output


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--capture',type=Path,action='append',required=True)
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args();inputs={}
    names=tuple(PINS)
    for name in names:
        matches=[root/name.lstrip('/') for root in args.capture if (root/name.lstrip('/')).is_file()]
        need(len(matches)==1,'source-capture-count');inputs[name]=matches[0].read_bytes()
    here=Path(__file__).resolve().parent
    sources={name: (here/name).read_bytes() for name in [*(n+'.py' for n in MODULES),
                                                       'native_guard.py','coordinator-hook.sh']}
    output=transform(inputs,sources)
    args.output.mkdir(mode=0o700)
    rows=[]
    for path,raw in sorted(output.items()):
        target=args.output/path.lstrip('/');target.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
        with os.fdopen(fd,'wb') as stream:stream.write(raw)
        rows.append({'path':path,'before_sha256':digest(inputs[path]) if path in inputs else None,
                     'after_sha256':digest(raw),'mode':NATIVE_MODES.get(path,'0644')})
    fd=os.open(args.output/'manifest.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'w') as stream:
        stream.write(json.dumps({'sourceOnly':True,'changes':rows},indent=2)+'\n')


if __name__=='__main__':main()
