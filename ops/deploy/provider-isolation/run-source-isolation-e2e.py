#!/usr/bin/env python3
"""Run the opt-in worker E2E against a private disposable PostgreSQL cluster.

Never reads a configured application DATABASE_URL or connects to a project DB.
Requires Node 24, repository dependencies and PostgreSQL >=17 tools on PATH.
"""
import os
from pathlib import Path
import pwd
import re
import shutil
import socket
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parents[3]
DATABASE = 'test_source_isolation_race'


def main():
    if os.geteuid() == 0:
        raise RuntimeError('run as an unprivileged operating-system user')
    tools = {name: shutil.which(name) for name in ('initdb', 'pg_ctl', 'createdb', 'psql', 'node', 'npm')}
    if any(value is None for value in tools.values()) or not (REPO / 'node_modules/prisma/build/index.js').is_file():
        raise RuntimeError('PostgreSQL tools, Node, npm and repository dependencies are required')
    major = subprocess.check_output([tools['node'], '-p', 'process.versions.node.split(".")[0]'], text=True).strip()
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
    safe_to_remove = True

    def run(args, **kwargs):
        return subprocess.run(args, cwd=REPO, env=env, check=True, **kwargs)

    try:
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = str(listener.getsockname()[1])
        run([tools['initdb'], '-D', str(data), '--auth=trust', '--encoding=UTF8', '--no-locale'],
            stdout=subprocess.DEVNULL)
        start_attempted = True
        run([tools['pg_ctl'], '-D', str(data), '-l', str(root / 'postgres.log'), '-o',
             f'-h 127.0.0.1 -p {port} -k {root}', 'start'], stdout=subprocess.DEVNULL)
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
        env.update(DATABASE_URL=url, SOURCE_ISOLATION_TEST_DATABASE_URL=url, SOURCE_ISOLATION_TEST_PG_ROOT=str(root))
        run([tools['node'], 'node_modules/prisma/build/index.js', 'generate'], stdout=subprocess.DEVNULL)
        run([tools['node'], 'node_modules/prisma/build/index.js', 'db', 'push'], stdout=subprocess.DEVNULL)
        # db push initializes the new schema; reconstruct the legacy cursor
        # shape and seed synthetic pre-migration state before applying SQL.
        run(sql + ['-c', 'DROP INDEX cursor_checkpoints_tenant_binding_provider_key; '
                   'ALTER TABLE cursor_checkpoints DROP COLUMN provider_key; '
                   'CREATE UNIQUE INDEX cursor_checkpoints_tenant_id_source_binding_id_key '
                   'ON cursor_checkpoints(tenant_id,source_binding_id); '
                   "INSERT INTO cursor_checkpoints(id,tenant_id,workspace_id,source_binding_id,cursor_payload,updated_at) "
                   "VALUES ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002',"
                   "'20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000004',"
                   "'{\"cursor\":\"legacy-synthetic\"}',now())"], stdout=subprocess.DEVNULL)
        run(sql + ['-c', 'ALTER TABLE source_bindings DROP COLUMN source_authority_epoch; '
                   'ALTER TABLE source_catalog_entries DROP COLUMN source_authority_epoch; '
                   'ALTER TABLE capability_profiles DROP COLUMN source_authority_epoch'], stdout=subprocess.DEVNULL)
        run(sql + ['-c', 'DROP TABLE source_scan_admissions,source_scan_role_scopes,source_observation_inbox,source_observation_batches,source_observation_projections; '
                   'CREATE ROLE social_monitor_public_schema_owner NOLOGIN; '
                   'CREATE ROLE social_monitor_tenant_system_runtime NOLOGIN; '
                   'GRANT USAGE,CREATE ON SCHEMA public TO social_monitor_public_schema_owner; '
                   'ALTER TABLE scan_leases OWNER TO social_monitor_public_schema_owner;'], stdout=subprocess.DEVNULL)
        migration = (REPO / 'prisma/migrations/20260723153000_tenant_row_level_security/migration.sql').read_text()
        start = migration.index('CREATE OR REPLACE FUNCTION public.social_monitor_rls_system_access()')
        end = migration.index('DO $tenant_root_rls$')
        run(sql + ['-c', migration[start:end]], stdout=subprocess.DEVNULL)
        for table in ('cursor_checkpoints', 'scan_attempts', 'scan_failure_queue_entries', 'source_candidate_memory', 'source_bindings', 'scan_policies', 'scan_jobs', 'outbox_events'):
            run(sql + ['-c', f'ALTER TABLE {table} OWNER TO social_monitor_public_schema_owner; '
                       f'ALTER TABLE {table} ENABLE ROW LEVEL SECURITY; CREATE POLICY tenant_isolation ON {table} '
                       'USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id)) '
                       'WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))'],
                stdout=subprocess.DEVNULL)
        run(sql + ['-c', 'ALTER TABLE source_catalog_entries OWNER TO social_monitor_public_schema_owner; '
                   'ALTER TABLE capability_profiles OWNER TO social_monitor_public_schema_owner'], stdout=subprocess.DEVNULL)
        run(sql + ['-f', 'prisma/migrations/20261228120000_scan_source_admission/migration.sql'], stdout=subprocess.DEVNULL)
        legacy = run(sql + ['-At', '-c', "SELECT provider_key IS NULL AND cursor_payload->>'cursor'='legacy-synthetic' "
                            "FROM cursor_checkpoints WHERE id='20000000-0000-4000-8000-000000000001'"],
                     stdout=subprocess.PIPE, text=True).stdout.strip()
        if legacy != 't':
            raise RuntimeError('legacy cursor migration did not preserve unassigned state')
        run([tools['npm'], 'run', 'check:collection-outage-lifecycle'])
        # Legacy article-capture regressions use isolated schemas in this same
        # verified private cluster, never an inherited database URL.
        env['INGESTION_CAPTURE_TEST_DATABASE_URL'] = url
        run([tools['node'], 'node_modules/jest/bin/jest.js', '--config', 'jest.config.ts', '--runInBand',
             '--runTestsByPath',
             'libs/ingestion/adapters/persistence/prisma/prisma-article-capture.postgres.spec.ts',
             'libs/ingestion/adapters/persistence/prisma/prisma-google-article-capture.postgres.spec.ts',
             'scripts/lib/x-historical-missing-only.postgres.spec.ts'])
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
        run([tools['node'], 'node_modules/prisma/build/index.js', 'db', 'push'], stdout=subprocess.DEVNULL)
        run([tools['npm'], 'run', 'check:scan-retry-claims:postgres'])
    finally:
        if start_attempted:
            status = subprocess.run([tools['pg_ctl'], '-D', str(data), 'status'], cwd=REPO, env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            if status.returncode == 0:
                try:
                    run([tools['pg_ctl'], '-D', str(data), '-m', 'fast', 'stop'], stdout=subprocess.DEVNULL)
                except subprocess.CalledProcessError:
                    safe_to_remove = False
                    print(f'Test cluster did not stop; retained {root}', file=sys.stderr)
                    raise
            elif status.returncode != 3:
                safe_to_remove = False
                raise RuntimeError(f'Could not establish test cluster status; retained {root}')
        if safe_to_remove:
            shutil.rmtree(root)


if __name__ == '__main__':
    main()
