#!/usr/bin/env python3
"""Run the opt-in worker E2E against a private disposable PostgreSQL cluster.

Never reads a configured application DATABASE_URL or connects to a project DB.
Requires Node 24, repository dependencies and PostgreSQL >=17 tools on PATH.
"""
import os
from pathlib import Path
import pwd
import re
import signal
import shutil
import socket
import subprocess
import sys
import tempfile
from source_containment import ContainmentCustody, TerminationState, run_contained

REPO = Path(__file__).resolve().parents[3]
DATABASE = 'test_source_isolation_race'


def set_verified_test_database_environment(env, url, root):
    # Called only after the caller has verified the private cluster identity.
    env.update(DATABASE_URL=url, SOURCE_ISOLATION_TEST_DATABASE_URL=url,
               SOURCE_ISOLATION_TEST_PG_ROOT=str(root), SOURCE_ISOLATION_PG_REQUIRED='1')


def stop_test_cluster(pg_ctl, data, env, root):
    try:
        status = subprocess.run([pg_ctl, '-D', str(data), 'status'], cwd=REPO, env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=15)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f'Test cluster status timed out; retained {root}') from error
    if status.returncode == 0:
        try:
            subprocess.run([pg_ctl, '-D', str(data), '-m', 'fast', 'stop'], cwd=REPO, env=env,
                           stdout=subprocess.DEVNULL, check=True, timeout=120)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f'Test cluster did not stop; retained {root}') from error
    elif status.returncode != 3:
        raise RuntimeError(f'Could not establish test cluster status; retained {root}')


def main(termination):
    if os.geteuid() == 0:
        raise RuntimeError('run as an unprivileged operating-system user')
    if sys.platform != 'linux':
        raise RuntimeError('source-isolation E2E requires Linux cgroup v2 containment')
    tools = {name: shutil.which(name) for name in ('initdb', 'pg_ctl', 'createdb', 'psql', 'node', 'npm')}
    if any(value is None for value in tools.values()) or not (REPO / 'node_modules/prisma/build/index.js').is_file():
        raise RuntimeError('PostgreSQL tools, Node, npm and repository dependencies are required')
    major = subprocess.check_output([tools['node'], '-p', 'process.versions.node.split(".")[0]'], text=True, timeout=15).strip()
    if not major.isdigit() or int(major) != 24:
        raise RuntimeError('Node 24 is required')
    env = {key: value for key, value in os.environ.items() if not key.startswith('PG')}
    env.pop('DATABASE_URL', None)
    root = None
    for _ in range(20):
        candidate = Path(tempfile.mkdtemp(prefix='TEST-source-isolation-pg.', dir='/tmp'))
        if re.fullmatch(r'/tmp/TEST-source-isolation-pg\.[A-Za-z0-9]+', str(candidate)):
            root = candidate
            break
        shutil.rmtree(candidate)
    if root is None:
        raise RuntimeError('could not create a private temporary directory')
    os.chmod(root, 0o700)
    data = root / 'data'
    start_attempted = False
    start_confirmed = False
    safe_to_remove = True
    custody = ContainmentCustody()
    cleaning = False

    def run(args, **kwargs):
        result = subprocess.run(args, cwd=REPO, env=env, check=True, timeout=120, **kwargs)
        if not cleaning:
            termination.check()
        return result

    def contained(kind):
        termination.check()
        run_contained([tools['node'], '--experimental-strip-types',
                       'ops/deploy/provider-isolation/run-contained-test.mts', kind],
                      cwd=REPO, env=env, timeout=345 if kind == 'lifecycle' else 300,
                      custody=custody, termination=termination)

    try:
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = str(listener.getsockname()[1])
        run([tools['initdb'], '-D', str(data), '--auth=trust', '--encoding=UTF8', '--no-locale'],
            stdout=subprocess.DEVNULL)
        start_attempted = True
        run([tools['pg_ctl'], '-D', str(data), '-l', str(root / 'postgres.log'), '-o',
             f'-h 127.0.0.1 -p {port} -k {root}', 'start'], stdout=subprocess.DEVNULL, start_new_session=True)
        start_confirmed = True
        run([tools['createdb'], '-h', str(root), '-p', port, DATABASE])
        sql = [tools['psql'], '-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', port, '-d', DATABASE]
        identity = run(sql + ['-At', '-c', "SELECT current_setting('data_directory'),current_database(),current_setting('server_version_num')"],
                       stdout=subprocess.PIPE, text=True).stdout.strip().split('|')
        if len(identity) != 3 or Path(identity[0]).resolve() != data.resolve() or identity[1] != DATABASE or int(identity[2]) < 170000:
            raise RuntimeError('test database identity mismatch')
        username = pwd.getpwuid(os.geteuid()).pw_name
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]*', username):
            raise RuntimeError('unsupported operating-system user name')
        url = f'postgresql://{username}@127.0.0.1:{port}/{DATABASE}'
        set_verified_test_database_environment(env, url, root)
        contained('prisma-generate')
        contained('prisma-push')
        # db push initializes the new schema; reconstruct the legacy cursor
        # shape and seed synthetic pre-migration state before applying SQL.
        run(sql + ['-c', 'DROP INDEX cursor_checkpoints_generation_key; '
                   'ALTER TABLE cursor_checkpoints DROP COLUMN provider_key, DROP COLUMN binding_epoch, '
                   'DROP COLUMN catalog_epoch, DROP COLUMN profile_epoch; '
                   'CREATE UNIQUE INDEX cursor_checkpoints_tenant_id_source_binding_id_key '
                   'ON cursor_checkpoints(tenant_id,source_binding_id); '
                   "INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,cursor_payload,updated_at) "
                   "VALUES ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002',"
                   "'20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000004',"
                   "'{\"cursor\":\"legacy-synthetic\"}',now())"], stdout=subprocess.DEVNULL)
        run(sql + ['-c', 'ALTER TABLE source_bindings DROP COLUMN source_authority_epoch; '
                   'ALTER TABLE source_catalog_entries DROP COLUMN source_authority_epoch; '
                   'ALTER TABLE capability_profiles DROP COLUMN source_authority_epoch; ALTER TABLE scan_jobs DROP COLUMN source_attempt_epoch'], stdout=subprocess.DEVNULL)
        run(sql + ['-c', 'DROP TABLE source_scan_admissions,source_scan_role_scopes,source_observation_inbox,source_observation_batches,source_observation_projections,scan_retry_lane_service; '
                   'ALTER TABLE scan_failure_queue_entries DROP COLUMN last_claimed_at; '
                   'DROP INDEX scan_retry_lane_pending_idx; '
                   'CREATE ROLE social_monitor_public_schema_owner NOLOGIN; '
                   'CREATE ROLE social_monitor_tenant_system_runtime NOLOGIN; '
                   'CREATE ROLE social_monitor_reader_summary_publication_owner NOLOGIN; '
                   'GRANT USAGE,CREATE ON SCHEMA public TO social_monitor_public_schema_owner; '
                   'ALTER TABLE scan_leases OWNER TO social_monitor_public_schema_owner;'], stdout=subprocess.DEVNULL)
        migration = (REPO / 'prisma/migrations/20260723153000_tenant_row_level_security/migration.sql').read_text()
        start = migration.index('CREATE OR REPLACE FUNCTION public.social_monitor_rls_system_access()')
        end = migration.index('DO $tenant_root_rls$')
        run(sql + ['-c', migration[start:end]], stdout=subprocess.DEVNULL)
        for table in ('cursor_checkpoints', 'scan_leases', 'scan_attempts', 'scan_failure_queue_entries', 'source_candidate_memory', 'source_bindings', 'scan_policies', 'scan_jobs', 'outbox_events', 'source_items', 'feed_items'):
            run(sql + ['-c', f'ALTER TABLE {table} OWNER TO social_monitor_public_schema_owner; '
                       f'ALTER TABLE {table} ENABLE ROW LEVEL SECURITY; CREATE POLICY tenant_isolation ON {table} '
                       'USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) '
                       'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))'],
                stdout=subprocess.DEVNULL)
        run(sql + ['-c', 'ALTER TABLE source_catalog_entries OWNER TO social_monitor_public_schema_owner; '
                   'ALTER TABLE capability_profiles OWNER TO social_monitor_public_schema_owner'], stdout=subprocess.DEVNULL)
        run(sql + ['-f', 'prisma/migrations/20261228120000_scan_source_admission/migration.sql'], stdout=subprocess.DEVNULL)
        run(sql + ['-f', 'prisma/migrations/20261229120000_scan_retry_fair_claim_order/migration.sql'], stdout=subprocess.DEVNULL)
        legacy = run(sql + ['-At', '-c', "SELECT provider_key IS NULL AND cursor_payload->>'cursor'='legacy-synthetic' "
                            "FROM cursor_checkpoints WHERE id='20000000-0000-4000-8000-000000000001'"],
                     stdout=subprocess.PIPE, text=True).stdout.strip()
        if legacy != 't':
            raise RuntimeError('legacy cursor migration did not preserve unassigned state')
        contained('lifecycle')
        # Legacy article-capture regressions use isolated schemas in this same
        # verified private cluster, never an inherited database URL.
        env['INGESTION_CAPTURE_TEST_DATABASE_URL'] = url
        contained('articles')
        env.pop('INGESTION_CAPTURE_TEST_DATABASE_URL', None)
        # Exercise the existing retry ownership contract on a second, fresh
        # database in this same verified disposable cluster.
        retry_database = 'architecture_reliability_test_source_claims'
        run([tools['createdb'], '-h', str(root), '-p', port, retry_database])
        retry_url = f'postgresql://{username}@127.0.0.1:{port}/{retry_database}'
        retry_sql = [tools['psql'], '-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', port, '-d', retry_database]
        retry_identity = run(retry_sql + ['-At', '-c',
            "SELECT current_setting('data_directory'),current_database()"],
            stdout=subprocess.PIPE, text=True).stdout.strip().split('|')
        if len(retry_identity) != 2 or Path(retry_identity[0]).resolve() != data.resolve() or retry_identity[1] != retry_database:
            raise RuntimeError('retry test database identity mismatch')
        env['DATABASE_URL'] = retry_url
        env['SCAN_RETRY_TEST_DATABASE_URL'] = retry_url
        contained('prisma-push')
        run(retry_sql + ['-c', 'DROP TABLE scan_retry_lane_service; '
                         'ALTER TABLE scan_failure_queue_entries DROP COLUMN last_claimed_at; '
                         'DROP INDEX scan_retry_lane_pending_idx; '
                         'GRANT USAGE,CREATE ON SCHEMA public TO social_monitor_public_schema_owner; '
                         'ALTER TABLE scan_failure_queue_entries OWNER TO social_monitor_public_schema_owner'], stdout=subprocess.DEVNULL)
        run(retry_sql + ['-c', migration[start:end]], stdout=subprocess.DEVNULL)
        run(retry_sql + ['-f', 'prisma/migrations/20261229120000_scan_retry_fair_claim_order/migration.sql'], stdout=subprocess.DEVNULL)
        contained('retry')
    finally:
        cleaning = True
        if custody.unproven or (start_attempted and not start_confirmed):
            safe_to_remove = False
            print(f'Test containment or cluster startup unproven; retained {root}', file=sys.stderr)
        if start_attempted and safe_to_remove:
            stop_test_cluster(tools['pg_ctl'], data, env, root)
        if safe_to_remove:
            shutil.rmtree(root)


if __name__ == '__main__':
    termination = TerminationState()
    signal.signal(signal.SIGTERM, termination.handle)
    signal.signal(signal.SIGINT, termination.handle)
    main(termination)
    termination.check()
