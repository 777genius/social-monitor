"""Fixed, host-owned READ ONLY aggregate observation; no runtime grants or SQL input.

Use the existing peer-postgres execution boundary. The observer explicitly
verifies superuser visibility inside a read-only snapshot instead of accepting
a zero hidden by FORCE RLS. Only aggregate counts leave the database.
"""
from contract import Denied, digest, require
from exact_migration_identity import IdentityLease
from operator_config import decode, exact

SQL = r"""BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout='5000ms';
SET LOCAL search_path=pg_catalog,public;
SELECT count(*)=2 AS preliminary_present FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname IN ('reader_preliminary_publications','reader_preliminary_publication_sources')
 AND c.relkind='r' \gset
\if :preliminary_present
LOCK TABLE public.reader_preliminary_publications,public.reader_preliminary_publication_sources IN ACCESS SHARE MODE;
SELECT json_build_object('version',1,'system_identifier',(SELECT system_identifier::text FROM pg_control_system()),
 'database',current_database(),'port',current_setting('port'),'observer_role',current_user,
 'complete_visibility',(SELECT rolsuper FROM pg_roles WHERE rolname=current_user),
 'read_only',current_setting('transaction_read_only')='on','snapshot',pg_current_snapshot()::text,
 'observed_at',statement_timestamp()::text,'tables',2,
 'active',(SELECT count(*) FROM public.reader_preliminary_publications WHERE status='active'),
 'payloads',(SELECT count(*) FROM public.reader_preliminary_publications WHERE edition IS NOT NULL),
 'source_references',(SELECT count(*) FROM public.reader_preliminary_publication_sources),
 'api_sessions',(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
   AND application_name='social-monitor/runtime/api-gateway'),
 'prepared_transactions',(SELECT count(*) FROM pg_prepared_xacts WHERE database=current_database()));
\else
SELECT json_build_object('version',1,'system_identifier',(SELECT system_identifier::text FROM pg_control_system()),
 'database',current_database(),'port',current_setting('port'),'observer_role',current_user,
 'complete_visibility',(SELECT rolsuper FROM pg_roles WHERE rolname=current_user),
 'read_only',current_setting('transaction_read_only')='on','snapshot',pg_current_snapshot()::text,
 'observed_at',statement_timestamp()::text,
 'tables',(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
   AND c.relname IN ('reader_preliminary_publications','reader_preliminary_publication_sources')),
 'active',NULL,'payloads',NULL,'source_references',NULL,'api_sessions',NULL,'prepared_transactions',NULL);
\endif
ROLLBACK;
"""


def observe(core, *, absent=False):
    raw = IdentityLease.command(['/usr/bin/psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', 'social_monitor'],
        data=SQL, application_name='social-monitor-d5-target-publication-observer', read_only=True)
    value = decode(raw.encode(), 16384)
    exact(value, ('version', 'system_identifier', 'database', 'port', 'observer_role', 'complete_visibility',
                  'read_only', 'snapshot', 'observed_at', 'tables', 'active', 'payloads', 'source_references',
                  'api_sessions', 'prepared_transactions'))
    require(value['version'] == 1 and value['system_identifier'] == core.c['backup_identity']['system_identifier']
            and value['database'] == 'social_monitor' and value['port'] == '5432'
            and value['observer_role'] == 'postgres' and value['complete_visibility'] is True
            and value['read_only'] is True and isinstance(value['snapshot'], str) and value['snapshot']
            and isinstance(value['observed_at'], str) and value['observed_at'], 'database-evidence')
    require(type(value['tables']) is int and value['tables'] in ((0, 2) if absent else (2,)),
            'database-evidence')
    if value['tables'] == 0:
        require(all(value[k] is None for k in ('active', 'payloads', 'source_references',
                                              'api_sessions', 'prepared_transactions')),
                'database-evidence')
    else:
        require(all(type(value[k]) is int and value[k] >= 0 for k in
                    ('active', 'payloads', 'source_references', 'api_sessions', 'prepared_transactions')),
                'database-evidence')
    return value


def empty(core, *, absent=False, stopped_api=False):
    value = observe(core, absent=absent)
    quiescence = None
    if stopped_api:
        # pg_stat_activity is not MVCC payload state. A commit may occur after
        # the first snapshot but before its session-count expression sees zero.
        # Prove quiescence first, then take a NEW read-only payload snapshot.
        require(value['tables'] == 2 and value['api_sessions'] == 0
                and value['prepared_transactions'] == 0, 'exact-transition-outcome-uncertain')
        quiescence = value
        value = observe(core)
    def refuse(code, kind):
        error = Denied(code)
        error.publication_diagnostic = {'kind': kind, 'observation': value}
        if quiescence is not None:
            error.publication_diagnostic['quiescence_sha256'] = digest(quiescence)
        raise error
    if value['tables'] != 0 and any(value[k] != 0 for k in
            ('active', 'payloads', 'source_references', 'prepared_transactions')):
        refuse('exact-transition-evidence-changed', 'preliminary-payloads-or-transactions-remain')
    if stopped_api:
        if value['tables'] != 2 or value['api_sessions'] != 0:
            refuse('exact-transition-outcome-uncertain', 'api-sessions-not-proven-absent')
        value = {**value, 'quiescence_sha256': digest(quiescence)}
    return value
