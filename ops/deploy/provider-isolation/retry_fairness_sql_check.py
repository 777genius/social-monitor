"""Run the actual retry-claim SQL on a private PostgreSQL fixture."""
from pathlib import Path
import re
import subprocess
from uuid import uuid4
import psycopg2

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
DATABASE = 'test_retry_fairness_sql'
OWNER = 'social_monitor_public_schema_owner'


def check(case):
    bootstrap = case.connect(case.user, 'postgres'); bootstrap.autocommit = True
    admin = None
    created_role = created_capability = created_worker = created_db = False
    try:
        with bootstrap.cursor() as cur:
            cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (OWNER,))
            if cur.fetchone() is None:
                cur.execute(f'CREATE ROLE {OWNER} NOLOGIN'); created_role = True
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname='social_monitor_tenant_system_runtime'")
            if cur.fetchone() is None:
                cur.execute('CREATE ROLE social_monitor_tenant_system_runtime NOLOGIN'); created_capability = True
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname='test_lane_worker'")
            if cur.fetchone() is not None:
                raise AssertionError('test worker role already exists')
            cur.execute('CREATE ROLE test_lane_worker NOLOGIN INHERIT'); created_worker = True
            cur.execute('GRANT social_monitor_tenant_system_runtime TO test_lane_worker')
            cur.execute(f'CREATE DATABASE {DATABASE}'); created_db = True
        admin = case.connect(case.user, DATABASE); admin.autocommit = True
        with admin.cursor() as cur:
            cur.execute(f'GRANT CREATE ON SCHEMA public TO {OWNER}')
            rls = (REPO / 'prisma/migrations/20260723153000_tenant_row_level_security/migration.sql').read_text()
            cur.execute(rls[rls.index('CREATE OR REPLACE FUNCTION public.social_monitor_rls_system_access()'):
                            rls.index('DO $tenant_root_rls$')])
            cur.execute('CREATE TABLE scan_failure_queue_entries ('
                        'id uuid PRIMARY KEY, tenant_id uuid, workspace_id uuid, scan_job_id uuid, interest_id uuid, '
                        'source_binding_id uuid, scan_policy_id uuid, provider_key text, source_query jsonb, '
                        'correlation_id text, causation_id text, attempt_number int, retry_budget int, '
                        'next_attempt_number int, failure_reason text, status text, claim_token uuid, '
                        'claimed_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(), '
                        'CHECK ((claim_token IS NULL) = (claimed_until IS NULL)))')
            cur.execute(f'ALTER TABLE scan_failure_queue_entries OWNER TO {OWNER}')
            cur.execute('ALTER TABLE scan_failure_queue_entries ENABLE ROW LEVEL SECURITY')
            cur.execute('ALTER TABLE scan_failure_queue_entries FORCE ROW LEVEL SECURITY')
            cur.execute('CREATE POLICY tenant_isolation ON scan_failure_queue_entries '
                        'USING (social_monitor_rls_workspace_match(tenant_id, workspace_id)) '
                        'WITH CHECK (social_monitor_rls_workspace_match(tenant_id, workspace_id))')
            cur.execute('GRANT SELECT, UPDATE ON scan_failure_queue_entries TO social_monitor_tenant_system_runtime')
            cur.execute((REPO / 'prisma/migrations/20261229120000_scan_retry_fair_claim_order/migration.sql').read_text())
            ids = [str(uuid4()) for _ in range(3)]
            tenant, workspace, binding_a, binding_b = (str(uuid4()) for _ in range(4))
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-01'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-02')",
                        (ids[0],tenant,workspace,binding_a,ids[2],tenant,workspace,binding_a))
            source = (REPO / 'libs/ingestion/adapters/persistence/prisma/prisma-scan-failure-queue.adapter.ts').read_text()
            match = re.search(r'this\.prisma\.\$queryRaw<readonly Claimed\[\]>`(.*?)`', source, re.S)
            if match is None: raise AssertionError('actual retry claim query not found')
            sql = match.group(1).replace('${params.limit}', '%s').replace('${params.visibilityTimeoutSeconds}', '%s')
            if '${' in sql: raise AssertionError('unexpected retry claim interpolation')
            cur.execute(sql, (1, 1, 300)); case.assertEqual(str(cur.fetchone()[0]), ids[0])
            cur.execute('UPDATE scan_failure_queue_entries SET claim_token=NULL, claimed_until=NULL WHERE id=%s', (ids[0],))
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-03')", (ids[1],tenant,workspace,binding_b))
            cur.execute(sql, (2, 2, 300))
            case.assertEqual({str(row[0]) for row in cur.fetchall()}, {ids[1], ids[2]})
            cur.execute('SELECT claim_token IS NULL AND claimed_until IS NULL, last_claimed_at IS NOT NULL '
                        'FROM scan_failure_queue_entries WHERE id=%s', (ids[0],))
            case.assertEqual(cur.fetchone(), (True, True))
            cur.execute('UPDATE scan_failure_queue_entries SET claim_token=NULL,claimed_until=NULL,last_claimed_at=NULL')
            cur.execute(sql, (2, 2, 300))
            case.assertEqual({str(row[0]) for row in cur.fetchall()}, {ids[0], ids[1]})
            # An acknowledged delivery deletes its queue row. Its sibling
            # must not lose the lane's service history and starve another
            # binding when the consumer requests one item at a time.
            cur.execute('DELETE FROM scan_failure_queue_entries')
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-01'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-02')",
                        (ids[0],tenant,workspace,binding_a,ids[2],tenant,workspace,binding_a))
            cur.execute(sql, (1, 1, 300)); case.assertEqual(str(cur.fetchone()[0]), ids[0])
            cur.execute('DELETE FROM scan_failure_queue_entries WHERE id=%s', (ids[0],))
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-03')", (ids[1],tenant,workspace,binding_b))
            cur.execute(sql, (1, 1, 300))
            case.assertEqual(str(cur.fetchone()[0]), ids[1], 'acknowledging a busy source must not starve a new binding')
            # A held claim and lane update for A must not prevent a distinct B
            # from claiming its item. Rollback must also roll back lane history.
            cur.execute('DELETE FROM scan_failure_queue_entries')
            cur.execute('DELETE FROM scan_retry_lane_service')
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-01'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-02')",
                        (ids[0],tenant,workspace,binding_a,ids[1],tenant,workspace,binding_b))
            held = case.connect(case.user, DATABASE)
            try:
                with held.cursor() as holding:
                    holding.execute(sql, (1, 1, 300)); case.assertEqual(str(holding.fetchone()[0]), ids[0])
                    cur.execute("SET statement_timeout='2s'")
                    cur.execute(sql, (1, 1, 300)); case.assertEqual(str(cur.fetchone()[0]), ids[1])
                    held.rollback()
                cur.execute('SELECT source_binding_id, last_served IS NOT NULL FROM scan_retry_lane_service')
                case.assertEqual({str(row[0]): row[1] for row in cur.fetchall()}, {binding_a: False, binding_b: True})
            finally:
                held.close()
            cur.execute('SET ROLE test_lane_worker')
            try:
                cur.execute("SELECT set_config('social_monitor.tenant_id',%s,false)", (tenant,))
                cur.execute("SELECT set_config('social_monitor.workspace_id',%s,false)", (workspace,))
                cur.execute('SELECT count(*) FROM scan_retry_lane_service'); case.assertEqual(cur.fetchone(), (2,))
                cur.execute("SELECT set_config('social_monitor.workspace_id',%s,false)", (str(uuid4()),))
                cur.execute('SELECT count(*) FROM scan_retry_lane_service'); case.assertEqual(cur.fetchone(), (0,))
                cur.execute("SELECT set_config('social_monitor.workspace_id',%s,false)", (workspace,))
                cur.execute('SELECT source_binding_id FROM scan_retry_lane_service FOR UPDATE')
                case.assertEqual(cur.fetchall(), [])
                cur.execute("SELECT set_config('social_monitor.system_access','true',false)")
                cur.execute('SELECT source_binding_id FROM scan_retry_lane_service FOR UPDATE')
                case.assertEqual(len(cur.fetchall()), 2)
                cur.execute(sql, (1, 1, 300))
                case.assertEqual([str(row[0]) for row in cur.fetchall()], [ids[0]])
                with case.assertRaises(psycopg2.errors.InsufficientPrivilege):
                    cur.execute('DELETE FROM scan_retry_lane_service')
            finally:
                cur.execute('RESET ROLE')
            # A second worker may otherwise choose a sibling of a lane whose
            # service row is locked by the first worker, and hold healthy B's
            # row while waiting for A's trigger update.
            cur.execute('DELETE FROM scan_failure_queue_entries')
            cur.execute('DELETE FROM scan_retry_lane_service')
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-01'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-02'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-03')",
                        (ids[0],tenant,workspace,binding_a,ids[2],tenant,workspace,binding_a,
                         ids[1],tenant,workspace,binding_b))
            held = case.connect(case.user, DATABASE)
            try:
                with held.cursor() as holding:
                    holding.execute(sql, (1, 1, 300)); case.assertEqual(str(holding.fetchone()[0]), ids[0])
                    cur.execute("SET statement_timeout='1s'")
                    cur.execute(sql, (2, 2, 300))
                    case.assertIn(ids[1], {str(row[0]) for row in cur.fetchall()})
                    held.rollback()
            finally:
                held.rollback()
                held.close()
            check_backup_round_trip(case, cur, tenant, workspace, binding_b)
            # Limit-one claims must not reserve unrelated lanes as a side
            # effect of discovering a ready row for each earlier lane.
            cur.execute('DELETE FROM scan_failure_queue_entries')
            cur.execute('DELETE FROM scan_retry_lane_service')
            id_c, binding_c = str(uuid4()), str(uuid4())
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-01'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-02'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-03')",
                        (ids[0],tenant,workspace,binding_a,ids[1],tenant,workspace,binding_b,id_c,tenant,workspace,binding_c))
            held_a, held_b = (case.connect(case.user, DATABASE) for _ in range(2))
            try:
                with held_a.cursor() as first, held_b.cursor() as second:
                    first.execute(sql, (1, 1, 300)); case.assertEqual(str(first.fetchone()[0]), ids[0])
                    second.execute(sql, (1, 1, 300)); case.assertEqual(str(second.fetchone()[0]), ids[1])
                    cur.execute(sql, (1, 1, 300)); case.assertEqual(str(cur.fetchone()[0]), id_c)
            finally:
                held_a.rollback(); held_b.rollback()
                held_a.close(); held_b.close()
            # A queue row can be locked without its lane lock (for example,
            # during a settlement). A single-item claim must skip that row's
            # lane and still return an unlocked source.
            cur.execute('DELETE FROM scan_failure_queue_entries')
            cur.execute('DELETE FROM scan_retry_lane_service')
            cur.execute("INSERT INTO scan_failure_queue_entries(id,tenant_id,workspace_id,source_binding_id,status,created_at) "
                        "VALUES (%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-01'),"
                        "(%s,%s,%s,%s,'RETRY_ENQUEUED','2001-01-02')",
                        (ids[0],tenant,workspace,binding_a,ids[1],tenant,workspace,binding_b))
            held = case.connect(case.user, DATABASE)
            try:
                with held.cursor() as holding:
                    holding.execute('SELECT id FROM scan_failure_queue_entries WHERE id=%s FOR UPDATE', (ids[0],))
                    cur.execute(sql, (1, 1, 300))
                    case.assertEqual([str(row[0]) for row in cur.fetchall()], [ids[1]])
            finally:
                held.rollback()
                held.close()
    finally:
        if admin is not None: admin.close()
        with bootstrap.cursor() as cur:
            if created_db: cur.execute(f'DROP DATABASE {DATABASE}')
            if created_role: cur.execute(f'DROP ROLE {OWNER}')
            if created_worker: cur.execute('DROP ROLE test_lane_worker')
            if created_capability: cur.execute('DROP ROLE social_monitor_tenant_system_runtime')
        bootstrap.close()


def check_backup_round_trip(case, admin_cursor, tenant, workspace, binding):
    """Exercise dump/restore of synthetic lane state and trigger, not production recovery."""
    restored_name = 'test_retry_restore_sql'
    admin_cursor.execute('SELECT last_served FROM scan_retry_lane_service WHERE tenant_id=%s AND workspace_id=%s '
                         'AND source_binding_id=%s', (tenant, workspace, binding))
    before = admin_cursor.fetchone()
    if before is None or before[0] is None:
        raise AssertionError('fixture has no served lane to restore')
    dump = subprocess.run(['pg_dump', '-h', '127.0.0.1', '-p', str(case.port), '-U', case.user, DATABASE],
                          check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30).stdout
    bootstrap = case.connect(case.user, 'postgres'); bootstrap.autocommit = True
    restored = None
    created = False
    try:
        with bootstrap.cursor() as cur:
            cur.execute(f'CREATE DATABASE {restored_name}'); created = True
        subprocess.run(['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', str(case.port),
                        '-U', case.user, '-d', restored_name], input=dump, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30)
        restored = case.connect(case.user, restored_name); restored.autocommit = True
        with restored.cursor() as cur:
            cur.execute('SELECT last_served FROM scan_retry_lane_service WHERE tenant_id=%s AND workspace_id=%s '
                        'AND source_binding_id=%s', (tenant, workspace, binding))
            case.assertEqual(cur.fetchone(), before)
            cur.execute('UPDATE scan_failure_queue_entries SET last_claimed_at=clock_timestamp() '
                        'WHERE tenant_id=%s AND workspace_id=%s AND source_binding_id=%s', (tenant, workspace, binding))
            case.assertGreater(cur.rowcount, 0)
            cur.execute('SELECT last_served FROM scan_retry_lane_service WHERE tenant_id=%s AND workspace_id=%s '
                        'AND source_binding_id=%s', (tenant, workspace, binding))
            case.assertGreater(cur.fetchone()[0], before[0])
    finally:
        if restored is not None: restored.close()
        with bootstrap.cursor() as cur:
            if created: cur.execute(f'DROP DATABASE {restored_name}')
        bootstrap.close()


def check_without_runtime_roles(case):
    """Ordered migration must also work in a role-free disposable database."""
    bootstrap = case.connect(case.user, 'postgres'); bootstrap.autocommit = True
    database = 'test_retry_migration_no_app'
    admin = None
    created_db = created_owner = False
    try:
        with bootstrap.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname IN ('social_monitor_app','social_monitor_tenant_system_runtime')")
            if cur.fetchone() is not None:
                raise AssertionError('test requires absent runtime roles')
            cur.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (OWNER,))
            if cur.fetchone() is None:
                cur.execute(f'CREATE ROLE {OWNER} NOLOGIN'); created_owner = True
            cur.execute(f'CREATE DATABASE {database}'); created_db = True
        admin = case.connect(case.user, database); admin.autocommit = True
        with admin.cursor() as cur:
            cur.execute(f'GRANT CREATE ON SCHEMA public TO {OWNER}')
            cur.execute('CREATE FUNCTION social_monitor_rls_system_access() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$')
            cur.execute('CREATE FUNCTION social_monitor_rls_workspace_match(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$')
            cur.execute('CREATE TABLE scan_failure_queue_entries (id uuid PRIMARY KEY, tenant_id uuid, workspace_id uuid, '
                        'source_binding_id uuid, status text, created_at timestamptz)')
            cur.execute(f'ALTER TABLE scan_failure_queue_entries OWNER TO {OWNER}')
            cur.execute((REPO / 'prisma/migrations/20261229120000_scan_retry_fair_claim_order/migration.sql').read_text())
            cur.execute("SELECT to_regclass('public.scan_retry_lane_service') IS NOT NULL")
            case.assertEqual(cur.fetchone(), (True,))
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname IN ('social_monitor_app','social_monitor_tenant_system_runtime')")
            case.assertIsNone(cur.fetchone())
    finally:
        if admin is not None: admin.close()
        with bootstrap.cursor() as cur:
            if created_db: cur.execute(f'DROP DATABASE {database}')
            if created_owner: cur.execute(f'DROP ROLE {OWNER}')
        bootstrap.close()
