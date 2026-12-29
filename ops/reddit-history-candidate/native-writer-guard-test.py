#!/usr/bin/env python3
"""Exercise the exact native guard query only against an owned disposable database."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

args = sys.argv[1:]
if len(args) == 4 and args[0] == '--socket':
    _, root, port, database = args
    if not re.fullmatch(r'/tmp/TEST-reddit-receipt-pg\.[A-Za-z0-9_]+', root) or not port.isdigit():
        raise SystemExit('synthetic socket required')
    info = Path(root).lstat()
    if not Path(root).is_dir() or Path(root).is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SystemExit('unsafe synthetic socket directory')
    command = ['/opt/homebrew/opt/postgresql@17/bin/psql', '-h', root, '-p', port, '-d', database]
elif len(args) == 3 and args[0] == '--docker':
    _, container, database = args
    if not re.fullmatch(r'[0-9a-f]{64}', container): raise SystemExit('synthetic container required')
    inspected = json.loads(subprocess.run(['docker','inspect',container], check=True, capture_output=True, text=True, timeout=20).stdout)
    if len(inspected) != 1 or inspected[0].get('Config',{}).get('Labels',{}).get('social-monitor.receipt.fixture') != '1' or inspected[0].get('HostConfig',{}).get('NetworkMode') != 'none':
        raise SystemExit('owned networkless fixture container required')
    command = ['docker','exec','-i',container,'psql','-U','postgres','-d',database]
else:
    raise SystemExit('expected synthetic socket or container')
if not re.fullmatch(r'test_reddit_receipt_[a-f0-9]{32}', database): raise SystemExit('synthetic database required')
command += ['-X','-v','ON_ERROR_STOP=1','-At']
def sql(query):
    return subprocess.run(command, input=query, text=True, capture_output=True, check=True, timeout=20).stdout.strip()
if sql('SELECT current_database()') != database: raise SystemExit('database identity mismatch')
if args[0] == '--socket' and Path(sql("SELECT current_setting('data_directory')")).resolve() != (Path(root)/'data').resolve():
    raise SystemExit('cluster identity mismatch')
role = sql("SELECT oid::text FROM pg_roles WHERE rolname='social_monitor_collection_v2'")
db_oid = sql('SELECT oid::text FROM pg_database WHERE datname=current_database()')
source_oid = sql("SELECT 'public.source_items'::regclass::oid::text")
feed_oid = sql("SELECT 'public.feed_items'::regclass::oid::text")
system = sql('SELECT system_identifier::text FROM pg_control_system()')
function = sql("SELECT encode(sha256(convert_to(pg_get_functiondef('public.social_monitor_current_source_guard()'::regprocedure),'UTF8')),'hex')")
if not all(re.fullmatch(r'[1-9][0-9]*', value) for value in (role,db_oid,source_oid,feed_oid,system)) or not re.fullmatch(r'[0-9a-f]{64}',function):
    raise SystemExit('invalid synthetic database identity')
script = Path('ops/reddit-history-candidate/native-writer-guard.sh').read_text()
start = script.index("  sql=$(cat <<'SQL'\n") + len("  sql=$(cat <<'SQL'\n")
end = script.index('\nSQL\n)', start)
query = script[start:end]
for old,new in [ ("'social_monitor'", "'"+database+"'"), ('7688442011877063482',system),
    ('oid=21368','oid='+db_oid), ('oid=21812','oid='+source_oid), ('oid=21999','oid='+feed_oid),
    ('34363338383300',role.encode().hex()+'00'), ('463883',role),
    ('7df095fe0eb11f4a07c47ee51856b2880caa55ec681b5c4d1cc4622fdbbb5142',function) ]:
    if old not in query: raise SystemExit('guard query anchor changed')
    query = query.replace(old,new)
if sql(query) != 'verified': raise SystemExit('matching synthetic guard refused')
for mutate,restore in [
    ('ALTER TABLE public.source_items DISABLE TRIGGER social_monitor_current_source_rows','ALTER TABLE public.source_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows'),
    ('ALTER ROLE social_monitor_collection_v2 LOGIN','ALTER ROLE social_monitor_collection_v2 NOLOGIN'),
    ('GRANT DELETE ON public.feed_items TO social_monitor_collection_v2','REVOKE DELETE ON public.feed_items FROM social_monitor_collection_v2'),
    ('ALTER TABLE public.feed_items NO FORCE ROW LEVEL SECURITY','ALTER TABLE public.feed_items FORCE ROW LEVEL SECURITY'),
    ("UPDATE public.source_bindings SET status='PAUSED' WHERE id='00000000-0000-7000-8000-000000006113'", "UPDATE public.source_bindings SET status='ENABLED' WHERE id='00000000-0000-7000-8000-000000006113'"),
    ("CREATE TRIGGER unexpected BEFORE INSERT ON public.source_items FOR EACH ROW EXECUTE FUNCTION public.social_monitor_current_source_guard('1')",'DROP TRIGGER unexpected ON public.source_items'),
]:
    sql(mutate)
    try:
        if sql(query) != 'refused': raise SystemExit('altered synthetic guard accepted')
    finally:
        sql(restore)
    if sql(query) != 'verified': raise SystemExit('restored synthetic guard refused')
print('Synthetic native writer guard rejects changed trigger, role, grants, RLS and extra trigger')
