"""Finite readonly observations after the unchanged native history qualification."""
import re
import subprocess
from policy import need
from binding import ATTEMPT

ENV={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C','LC_ALL':'C'}
FENCE='/usr/local/sbin/social-monitor-posts-generation-fence'
TG='/usr/local/lib/social-monitor/current-source-guard/current_telegram_channel_admission.py'


def command(args,timeout):
    result=subprocess.run(args,capture_output=True,timeout=timeout,pass_fds=(9,),env=ENV)
    need(result.returncode==0 and len(result.stdout)<=16384,'native-closure-observation')
    return result.stdout.decode('ascii').strip()


def verified(binding):
    attempt=binding['attempt'];need(re.fullmatch(ATTEMPT,attempt),'closure-attempt-shape')
    # This native verb performs catalog reads only. Never use reconcile-role,
    # admission-close, Docker rm or systemctl stop as a readonly observation.
    need(command([FENCE,'history-role-closed',attempt],20)=='social_monitor_collection_v2',
         'native-role-not-proven-closed')
    name='social-posts-'+attempt.lower()
    need(command(['/usr/bin/docker','container','ls','-a','--filter','name=^/'+name+'$',
                  '--format','{{.Names}}'],15)=='','native-container-not-absent')
    watchdog='social-posts-wd-'+attempt.split('-',1)[1]
    for suffix in ('.timer','.service'):
        raw=command(['/usr/bin/systemctl','show',watchdog+suffix,'--no-pager',
                     '--property=ActiveState,Job'],5)
        pairs=[line.split('=',1) for line in raw.splitlines()]
        need(all(len(pair)==2 for pair in pairs),'watchdog-observation-shape')
        values=dict(pairs)
        need(set(values)=={'ActiveState','Job'} and values['ActiveState'] in ('inactive','not-found')
             and values['Job'] in ('','0'),'native-watchdog-not-inactive')
    if binding['source']!='main':
        need(command(['/usr/bin/python3','-I','-S','-B',TG,'validate-terminal',attempt],20)
             =='TELEGRAM_TERMINAL_VALIDATED','native-telegram-terminal-refused')
    return True
