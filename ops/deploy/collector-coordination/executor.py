"""Read-only actual service identity; never re-export a trigger's InvocationID."""
import os
from pathlib import Path
import re
import subprocess
import time

from budget import SERVICE_SECONDS, deadline, duration_deadline
from policy import need, validate_owner

PROPERTIES = ('InvocationID', 'MainPID', 'ControlPID', 'InactiveExitTimestampMonotonic',
              'ExecStart', 'ActiveState', 'SubState', 'RuntimeMaxUSec', 'TimeoutStartUSec',
              'TimeoutStopUSec')


def process_birth(pid):
    """Kernel birth metadata only; replacement UIDs are not LIVE admission."""
    path = Path('/proc') / str(pid)
    raw = (path / 'stat').read_bytes()
    # comm is arbitrary kernel bytes (and can contain ')'); never decode it.
    end = raw.rfind(b') ')
    tail = raw[end + 2:].split()
    need(end > 0 and len(tail) >= 20 and re.fullmatch(rb'[0-9]+', tail[1])
         and re.fullmatch(rb'[1-9][0-9]*', tail[19]), 'executor-process-stat')
    return {'pid': pid, 'ppid': int(tail[1]), 'start_ticks': tail[19].decode('ascii')}


def process(pid):
    """LIVE admission retains root ownership and exact service cgroup."""
    birth = process_birth(pid)
    path = Path('/proc') / str(pid)
    status = (path / 'status').read_text()
    uid = re.search(r'^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$', status, re.M)
    need(uid is not None and all(value == '0' for value in uid.groups()), 'executor-process-owner')
    cgroup = (path / 'cgroup').read_text()
    need(len(cgroup) <= 16384 and cgroup.count('\n') == 1 and cgroup.startswith('0::/'), 'executor-cgroup')
    return dict(birth, cgroup=cgroup.strip()[3:])


def manager_number(properties, key):
    value = properties.get(key)
    need(type(value) is str and re.fullmatch(r'[0-9]{1,20}', value), 'executor-manager-shape')
    return int(value)


def service_leader(unit, properties):
    """Main's native owner guard requires exactly one live oneshot PID."""
    if unit != 'social-monitor-posts-auto-current.service':
        return manager_number(properties, 'MainPID')
    values = [properties.get(key) for key in ('MainPID', 'ControlPID')]
    need(all(type(value) is str and re.fullmatch(r'0|[1-9][0-9]{0,9}', value)
             for value in values), 'executor-manager-shape')
    live = [int(value) for value in values if value != '0']
    need(len(live) == 1 and live[0] > 1, 'executor-service-leader')
    return live[0]


def observe_snapshot(unit, properties, chain, boot_id, now_monotonic_us, now_epoch):
    """Validate a bounded fresh process chain and manager observation."""
    need(unit in SERVICE_SECONDS and set(properties) == set(PROPERTIES), 'executor-manager-shape')
    invocation = properties['InvocationID']
    need(re.fullmatch(r'[0-9a-f]{32}', invocation or '') and int(invocation, 16) != 0, 'executor-invocation')
    need(1 <= len(chain) <= 12 and properties['ActiveState'] in ('active', 'activating'), 'executor-active')
    leader = service_leader(unit, properties)
    need(leader > 1 and chain[-1]['pid'] == leader and chain[-1]['ppid'] == 1, 'executor-service-leader')
    need(all(p['cgroup'] == '/system.slice/' + unit for p in chain), 'executor-service-cgroup')
    expected_argv={'social-monitor-posts-auto-current.service':
                   '/usr/local/sbin/social-monitor-posts-once current-slot',
                   'social-monitor-telegram-channel.service':
                   '/usr/local/sbin/social-monitor-posts-once telegram-channel',
                   'social-monitor-telegram-extra.service':
                   '/var/lib/platform/social-monitor/tg-extra/run-channels.sh'}[unit]
    exec_start=properties['ExecStart']
    need(exec_start.count('argv[]=')==1 and 'argv[]='+expected_argv+' ; ' in exec_start
         and exec_start.startswith('{ path='+expected_argv.split(' ',1)[0]+' ; '),
         'executor-original-entrypoint')
    for child, parent in zip(chain, chain[1:]):
        need(child['ppid'] == parent['pid'] and int(parent['start_ticks']) <= int(child['start_ticks']),
             'executor-process-lineage')
    if unit == 'social-monitor-posts-auto-current.service':
        need(properties['SubState'] == 'start' and properties['TimeoutStartUSec'] == '1h'
             and properties['TimeoutStopUSec']=='1min 30s', 'executor-main-budget')
    else:
        expected = '35min' if unit == 'social-monitor-telegram-channel.service' else '1h 15min'
        need(properties['SubState'] == 'running' and properties['RuntimeMaxUSec'] == expected
             and properties['TimeoutStopUSec'] == '45s', 'executor-telegram-budget')
    started = manager_number(properties, 'InactiveExitTimestampMonotonic')
    # The sole live oneshot process may occupy either manager PID field;
    # the existing native owner guard binds that same pid= in ExecStart.
    need(re.search(r' ; pid='+str(leader)+r' ; ',properties['ExecStart']) is not None
         and started > 0,'executor-start-binding')
    owner = {'boot_id': boot_id, 'pid': leader, 'start_ticks': chain[-1]['start_ticks'],
             'invocation': invocation, 'unit': unit,
             'deadline': deadline(unit, started, now_monotonic_us, now_epoch)}
    validate_owner(owner)
    return owner


def observe(caller_pid,require_router=True,with_elapsed_bound=False):
    """Called by the additive router hook; no service start/stop or provider IO."""
    need(os.geteuid() == 0 and type(caller_pid) is int and caller_pid > 1, 'executor-root-caller')
    # The asserted caller must be our real ancestor in this same service,
    # including Bash command-substitution subshells; an unrelated live service
    # PID is not an executor identity that an external CLI can borrow.
    initial = process(os.getpid())
    unit = initial['cgroup'].removeprefix('/system.slice/')
    need(unit in SERVICE_SECONDS, 'executor-unit')
    args = ['/usr/bin/systemctl', 'show', unit, '--no-pager']
    args += ['--property=' + ','.join(PROPERTIES)]
    result = subprocess.run(args, capture_output=True, timeout=5, check=False,
                            env={'PATH': '/usr/bin:/bin', 'LANG': 'C'})
    need(result.returncode == 0 and len(result.stdout) <= 16384, 'executor-manager-observation')
    rows = result.stdout.decode('ascii').splitlines()
    need(all('=' in row for row in rows), 'executor-manager-shape')
    props = dict(row.split('=', 1) for row in rows)
    leader = service_leader(unit, props)
    chain = [initial]
    while chain[-1]['pid'] != leader and len(chain) < 12:
        need(chain[-1]['ppid'] > 1, 'executor-not-service-descendant')
        chain.append(process(chain[-1]['ppid']))
    need(any(item['pid']==caller_pid for item in chain),'executor-caller-not-ancestor')
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    # Map the service MONOTONIC allowance onto an ephemeral suspend-inclusive
    # bound. BOOT is sampled first: sampling/check latency cannot refill it.
    boot_anchor = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
    monotonic_us = time.clock_gettime_ns(time.CLOCK_MONOTONIC) // 1000
    wall_anchor = int(time.time())
    owner = observe_snapshot(unit, props, chain, boot, monotonic_us, wall_anchor)
    elapsed_bound = boot_anchor + max(0, owner['deadline'] - wall_anchor) * 1000000000
    router=Path('/usr/local/sbin/social-monitor-posts-once').lstat()
    router_identity=(router.st_dev,router.st_ino)
    routers=[]
    for item in chain:
        try:script=os.stat(Path('/proc')/str(item['pid'])/'fd/255')
        except FileNotFoundError:continue
        if (script.st_dev,script.st_ino)==router_identity:routers.append(item)
    need(bool(routers) or not require_router,'executor-native-router-required')
    if routers:
        # Outermost executing router, not its command-substitution subshells.
        # For extra this is the actual per-channel executor, not the longer-
        # lived wrapper, so birth/death reconciliation distinguishes its calls.
        owner['pid']=routers[-1]['pid'];owner['start_ticks']=routers[-1]['start_ticks']
    timeout_pins=[]
    if unit=='social-monitor-telegram-extra.service':
        for item in chain:
            proc=Path('/proc')/str(item['pid'])
            if os.readlink(proc/'exe')!='/usr/bin/timeout':continue
            with (proc/'cmdline').open('rb') as stream:raw=stream.read(16385)
            need(len(raw)<=16384,'executor-timeout-argv-bound')
            argv=raw.rstrip(b'\0').decode('ascii').split('\0')
            expected=['/usr/bin/timeout','--signal=TERM','--kill-after=45s','35m',
                      '/usr/local/sbin/social-monitor-posts-once','telegram-channel']
            need(len(argv)==7 and argv[:6]==expected and argv[6] in
                 ('machinelearningresearchnews','tldrtech'),'executor-native-timeout-contract')
            started=int(item['start_ticks'])*1000000//os.sysconf('SC_CLK_TCK')
            # Linux stat22 is start_boottime, unlike systemd's monotonic timestamp.
            # GNU timeout's relative realtime timer also includes suspend.
            end=duration_deadline(35*60,started,time.clock_gettime_ns(time.CLOCK_BOOTTIME)//1000,int(time.time()))
            owner['deadline']=min(owner['deadline'],end)
            elapsed_bound=min(elapsed_bound,started*1000+35*60*1000000000)
            timeout_pins.append((proc,raw))
        need(len(timeout_pins)==1 or (not require_router and not timeout_pins),
             'executor-native-timeout-required')
    need(all(process(p['pid']) == p for p in chain), 'executor-process-changed')
    current_router=Path('/usr/local/sbin/social-monitor-posts-once').lstat()
    need((current_router.st_dev,current_router.st_ino)==router_identity,'executor-router-source-replaced')
    for item in routers:
        script=os.stat(Path('/proc')/str(item['pid'])/'fd/255')
        need((script.st_dev,script.st_ino)==router_identity,'executor-native-router-changed')
    for proc,expected in timeout_pins:
        with (proc/'cmdline').open('rb') as stream:closing_argv=stream.read(16385)
        need(os.readlink(proc/'exe')=='/usr/bin/timeout' and closing_argv==expected,
             'executor-native-timeout-changed')
    closing = subprocess.run(args,capture_output=True,timeout=5,check=False,
                             env={'PATH':'/usr/bin:/bin','LANG':'C'})
    need(closing.returncode==0 and closing.stdout==result.stdout,'executor-manager-changed')
    return (owner,elapsed_bound) if with_elapsed_bound else owner


def exact_owner_dead(owner):
    """PID birth/boot proof only; expiry and a different current invocation are insufficient."""
    validate_owner(owner)
    boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    if boot!=owner['boot_id']:return True
    try:actual=process_birth(owner['pid'])
    except FileNotFoundError:return True
    return actual['start_ticks']!=owner['start_ticks']
