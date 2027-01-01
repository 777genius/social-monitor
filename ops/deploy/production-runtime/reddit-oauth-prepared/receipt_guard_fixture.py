#!/usr/bin/env python3
"""Emit synthetic catalog tests as SQL; never connects to a database itself."""
import argparse
import re
import subprocess
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--major', type=int, choices=(17, 18), required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[4]
base = root / 'ops/deploy/production-runtime/reddit-oauth-prepared'
source = (base / 'native-writer-guard-candidate.sh').read_text()
a = source.index("  sql=$(cat <<'SQL'\n") + len("  sql=$(cat <<'SQL'\n")
b = source.index('\nSQL\n)', a)
query = source[a:b]
replacements = [
    ("'34363338383300'", "encode(convert_to(:'fixture_role','UTF8')||decode('00','hex'),'hex')"),
    ("'social_monitor'", 'current_database()'), ("'7688442011877063482'", ":'fixture_system'"),
    ('oid=21368', 'oid=:fixture_db'), ('oid=21812', 'oid=:fixture_source'),
    ('oid=21999', 'oid=:fixture_feed'), ('463883', ':fixture_role'),
    ("'7df095fe0eb11f4a07c47ee51856b2880caa55ec681b5c4d1cc4622fdbbb5142'", ":'fixture_guard_sha'"),
]
for before, after in replacements:
    if before not in query:
        raise SystemExit('Native guard anchor changed')
    query = query.replace(before, after)
body = (root / 'scripts/backfill/rss-current-postgres-boundary-20261007/guard-body.sql').read_text()
migration = (base / 'receipt-candidate.sql').read_text()
print(r'''\set ON_ERROR_STOP on
SELECT 'SERVER_VERSION=' || current_setting('server_version') AS result;
DO $$ BEGIN
 IF current_database()<>'test_reddit_oauth_catalog' OR current_setting('server_version_num')::int / 10000 <> ''' + str(args.major) + r'''
 OR EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='public')
 OR EXISTS(SELECT 1 FROM pg_roles WHERE rolname LIKE 'social_monitor_%')
 THEN RAISE EXCEPTION 'Dedicated empty synthetic catalog database required'; END IF;
END $$;
CREATE ROLE social_monitor_public_schema_owner NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS;
CREATE ROLE social_monitor_collection_v2 NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOBYPASSRLS VALID UNTIL '2000-01-01';
CREATE TABLE public.source_items (id uuid,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,source_binding_id uuid,provider_key text NOT NULL,provider_item_id text NOT NULL,published_at timestamptz);
CREATE UNIQUE INDEX fixture_source_item_scope ON public.source_items(tenant_id,workspace_id,provider_key,provider_item_id);
CREATE TABLE public.feed_items (id uuid,tenant_id uuid,workspace_id uuid,interest_id uuid,source_binding_id uuid,provider_key text,source_item_id uuid,published_at timestamptz,status text);
CREATE TABLE public.feed_signal_baseline_samples (id uuid,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,interest_id uuid,provider_key text,feed_item_id uuid NOT NULL, CONSTRAINT fixture_baseline_scope UNIQUE(tenant_id,workspace_id,feed_item_id));
INSERT INTO public.source_items VALUES('10000000-0000-7000-8000-000000000001','00000000-0000-7000-8000-000000006101',
 '00000000-0000-7000-8000-000000006102','00000000-0000-7000-8000-000000006113','reddit','reddit:t3_test01','2026-12-19T12:00:00Z');
INSERT INTO public.feed_items VALUES('10000000-0000-7000-8000-000000000002','00000000-0000-7000-8000-000000006101',
 '00000000-0000-7000-8000-000000006102','00000000-0000-7000-8000-000000006105','00000000-0000-7000-8000-000000006113',
 'reddit','10000000-0000-7000-8000-000000000001','2026-12-19T12:00:00Z','VISIBLE');
ALTER TABLE source_items OWNER TO social_monitor_public_schema_owner;
ALTER TABLE feed_items OWNER TO social_monitor_public_schema_owner;
ALTER TABLE feed_signal_baseline_samples OWNER TO social_monitor_public_schema_owner;
ALTER SCHEMA public OWNER TO social_monitor_public_schema_owner;
ALTER TABLE source_items ENABLE ROW LEVEL SECURITY; ALTER TABLE source_items FORCE ROW LEVEL SECURITY;
ALTER TABLE feed_items ENABLE ROW LEVEL SECURITY; ALTER TABLE feed_items FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT ON source_items,feed_items TO social_monitor_collection_v2;
CREATE TABLE public.source_catalog_entries(id uuid,provider_key text);
CREATE TABLE public.source_bindings(id uuid,tenant_id uuid,workspace_id uuid,interest_id uuid,source_catalog_entry_id uuid,status text,deleted_at timestamptz);
INSERT INTO public.source_catalog_entries VALUES('00000000-0000-7000-8000-000000006100','reddit');
INSERT INTO public.source_bindings VALUES('00000000-0000-7000-8000-000000006113','00000000-0000-7000-8000-000000006101',
 '00000000-0000-7000-8000-000000006102','00000000-0000-7000-8000-000000006105',
 '00000000-0000-7000-8000-000000006100','ENABLED',NULL);
CREATE FUNCTION public.social_monitor_current_source_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY INVOKER
 SET search_path=pg_catalog AS $guard$''' + body + r'''$guard$;
ALTER FUNCTION public.social_monitor_current_source_guard() OWNER TO social_monitor_public_schema_owner;
REVOKE ALL ON FUNCTION public.social_monitor_current_source_guard() FROM PUBLIC;
DO $$ DECLARE writer oid; table_name text; BEGIN
 SELECT oid INTO STRICT writer FROM pg_roles WHERE rolname='social_monitor_collection_v2';
 FOREACH table_name IN ARRAY ARRAY['source_items','feed_items'] LOOP
   EXECUTE format('CREATE TRIGGER social_monitor_current_source_rows BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.social_monitor_current_source_guard(%L)',table_name,writer::text);
   EXECUTE format('CREATE TRIGGER social_monitor_current_source_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.social_monitor_current_source_guard(%L)',table_name,writer::text);
   EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER social_monitor_current_source_rows',table_name);
   EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER social_monitor_current_source_truncate',table_name);
 END LOOP;
END $$;''')
print(migration)
print(r'''
SELECT (SELECT oid FROM pg_roles WHERE rolname='social_monitor_collection_v2')::text AS fixture_role,
 (SELECT oid FROM pg_database WHERE datname=current_database())::text AS fixture_db,
 'public.source_items'::regclass::oid::text AS fixture_source,'public.feed_items'::regclass::oid::text AS fixture_feed,
 (SELECT system_identifier::text FROM pg_control_system()) AS fixture_system,
 encode(sha256(convert_to(pg_get_functiondef('public.social_monitor_current_source_guard()'::regprocedure),'UTF8')),'hex') AS fixture_guard_sha \gset
CREATE TEMP TABLE fixture_guard_result(result text);''')


def check(expected):
    print('TRUNCATE fixture_guard_result;\nINSERT INTO fixture_guard_result\n' + query + ';')
    print("DO $$ BEGIN IF (SELECT result FROM fixture_guard_result) <> '" + expected +
          "' THEN RAISE EXCEPTION 'native guard unexpected result'; END IF; END $$;")


check('verified')
tests = [
    'GRANT SELECT (attempt_id) ON social_monitor_oauth_receipt.effects TO social_monitor_collection_v2;',
    'GRANT CREATE ON SCHEMA social_monitor_oauth_receipt TO social_monitor_collection_v2;',
    'GRANT EXECUTE ON FUNCTION social_monitor_oauth_receipt.seal_completion(text,text,text,text) TO social_monitor_collection_v2;',
    'ALTER TABLE social_monitor_oauth_receipt.completions ADD COLUMN unexpected integer;',
    'ALTER FUNCTION social_monitor_oauth_receipt.verify_completion(text,text,text,text,text) SECURITY DEFINER;',
    "CREATE OR REPLACE FUNCTION social_monitor_oauth_receipt.verify_completion(p_attempt text,p_manifest text,p_partition text,p_plan text,p_seal text) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS 'SELECT true';",
    'CREATE ROLE fixture_outer NOLOGIN; CREATE ROLE fixture_nested NOLOGIN; GRANT social_monitor_oauth_receipt_owner TO fixture_outer; GRANT fixture_outer TO fixture_nested;',
    'DROP INDEX public.fixture_source_item_scope;',
    "DROP INDEX public.fixture_source_item_scope; CREATE UNIQUE INDEX fixture_source_item_scope ON public.source_items(tenant_id,workspace_id,provider_key,provider_item_id) WHERE provider_key='reddit';",
    'DROP INDEX public.fixture_source_item_scope; CREATE UNIQUE INDEX fixture_source_item_scope ON public.source_items(tenant_id,workspace_id,provider_key,provider_item_id text_pattern_ops);',
    'ALTER TABLE source_items DISABLE TRIGGER social_monitor_current_source_rows;',
    'ALTER TABLE feed_signal_baseline_samples DISABLE TRIGGER social_monitor_oauth_effect;',
    'GRANT TRIGGER ON feed_signal_baseline_samples TO social_monitor_collection_v2;',
    'GRANT TRUNCATE ON feed_signal_baseline_samples TO social_monitor_collection_v2;',
    'CREATE ROLE fixture_truncate_parent NOLOGIN; GRANT TRUNCATE ON feed_signal_baseline_samples TO fixture_truncate_parent; GRANT fixture_truncate_parent TO social_monitor_collection_v2;',
]
for mutation in tests:
    print('BEGIN;\n' + mutation)
    check('refused')
    print('ROLLBACK;')
check('verified')
print("SELECT 'FULL_GUARD_PIN=PASS' AS result;\nSELECT 'NEGATIVE_CASES=15_PASS' AS result;")
# Exercise the actual host transaction formatter with a synthetic already-present
# candidate; no user data, host custody or native process is involved.
attempt = '20261227T010204Z-11111111-1111-1111-1111-111111111111'
manifest, key, plan = 'a' * 64, 'c' * 64, 'b' * 64
print("SELECT social_monitor_oauth_receipt.register_admission('" + attempt + "','" + manifest + "','" + key + "','" + plan +
      "','00000000-0000-7000-8000-000000006101','00000000-0000-7000-8000-000000006102'," +
      "'00000000-0000-7000-8000-000000006105','00000000-0000-7000-8000-000000006113','2026-12-19',ARRAY['reddit:t3_test01']);")
print("INSERT INTO social_monitor_oauth_receipt.commits(attempt_id,transaction_id,selected,already_present,inserted,repaired,projected,baseline) " +
      "VALUES('" + attempt + "',txid_current(),1,1,0,0,0,0);")
print("SELECT social_monitor_oauth_receipt.close_admission('" + attempt + "');")
formatter = base / 'receipt-verify.sh'
formatter_text = formatter.read_text()
match = re.search(r'proof_sql="([\s\S]*?)"\n  guard_sql=', formatter_text)
if match is None:
    raise SystemExit('Receipt proof anchor changed')
proof = match.group(1).replace(r'\"', '"')
values = {'ids':'["t3_test01"]','attempt':attempt,'key':key,'plan':plan,'manifest':manifest,'day':'2026-12-19',
          'tenant':'00000000-0000-7000-8000-000000006101','workspace':'00000000-0000-7000-8000-000000006102',
          'interest':'00000000-0000-7000-8000-000000006105','binding':'00000000-0000-7000-8000-000000006113'}
proof = re.sub(r'\$(ids|attempt|key|plan|manifest|day|tenant|workspace|interest|binding)\b', lambda m: values[m.group(1)], proof)
print('BEGIN; ALTER TABLE public.feed_signal_baseline_samples DROP CONSTRAINT fixture_baseline_scope;')
print("DO $proof$ BEGIN IF (" + proof + ") IS DISTINCT FROM 'unknown' THEN RAISE EXCEPTION 'missing baseline unique index accepted'; END IF; END $proof$; ROLLBACK;")
atomic = subprocess.run(['bash','-c','source "$1"; reddit_oauth_atomic_seal_sql "$2" "$3" "$4" "$5" "$6" "$7"',
                         'fixture',str(formatter),query,proof,attempt,key,plan,manifest],check=True,capture_output=True,text=True).stdout
last = "SELECT seal_sha256 AS seal FROM social_monitor_oauth_receipt.completions WHERE attempt_id='" + attempt + "' AND kind='WRITES';"
if last not in atomic or '$fixture_sql$' in atomic:
    raise SystemExit('Atomic seal SQL anchor changed')
# psql does not expand variables inside DO dollar quotes. Render only the
# synthetic identities outside the statement, then execute the formatter output.
def render_expression(sql):
    if '$fixture_sql$' in sql:
        raise SystemExit('Synthetic SQL delimiter collision')
    expression = '$fixture_sql$' + sql + '$fixture_sql$'
    for name in ('fixture_guard_sha', 'fixture_system', 'fixture_role'):
        expression = f"replace({expression}, ':''{name}''', quote_literal(:'{name}'))"
    for name in ('fixture_role', 'fixture_db', 'fixture_source', 'fixture_feed'):
        expression = f"replace({expression}, ':{name}', :'{name}')"
    return expression


expression = render_expression(atomic)
print('SELECT ' + expression + r' AS synthetic_statement \gexec')
print("SELECT COALESCE((SELECT seal_sha256 FROM social_monitor_oauth_receipt.completions WHERE attempt_id='" + attempt + "' AND kind='WRITES'),'') AS fixture_seal \\gset")
print(r"""SELECT :'fixture_seal' ~ '^[a-f0-9]{64}$' AS seal_ok \gset
\if :seal_ok
SELECT 'ATOMIC_SEAL=PASS' AS result;
\else
DO $$ BEGIN RAISE EXCEPTION 'Atomic seal refused'; END $$;
\endif""")

# Run the exact host psql flags in the isolated container. Both temporary files
# live only in the container tmpfs and contain synthetic SQL.
print(r"\o /tmp/fixture-seal.sql")
print('SELECT ' + expression + ';')
print(r"\o")
print(r'''\! psql -X -v ON_ERROR_STOP=1 -At -d test_reddit_oauth_catalog -c "$(cat /tmp/fixture-seal.sql)" > /tmp/fixture-seal.out''')
print(r"SELECT pg_read_file('/tmp/fixture-seal.out') = E'BEGIN\nSET\nSET\nSET\nLOCK TABLE\nLOCK TABLE\nLOCK TABLE\nDO\nDO\nCOMMIT\n' || :'fixture_seal' || E'\n' AS stdout_ok \gset")
print(r"""\if :stdout_ok
SELECT 'PSQL_SEAL_STDOUT=PASS';
\else
DO $$ BEGIN RAISE EXCEPTION 'seal stdout mismatch'; END $$;
\endif""")
# Resolve an already committed seal while the same guard/proof locks are held.
existing = subprocess.run(['bash','-c','source "$1"; reddit_oauth_atomic_existing_seal_sql "$2" "$3" "$4" "$5" "$6" "$7"',
                           'fixture',str(formatter),query,proof,attempt,key,plan,manifest],check=True,capture_output=True,text=True).stdout
existing_expression = render_expression(existing)
print(r"\o /tmp/fixture-existing.sql")
print('SELECT ' + existing_expression + ';')
print(r"\o")
print(r'''\! psql -X -v ON_ERROR_STOP=1 -At -d test_reddit_oauth_catalog -c "$(cat /tmp/fixture-existing.sql)" > /tmp/fixture-existing.out''')
print(r"SELECT pg_read_file('/tmp/fixture-existing.out') = E'BEGIN\nSET\nSET\nSET\nLOCK TABLE\nLOCK TABLE\nLOCK TABLE\nDO\nDO\n' || :'fixture_seal' || E'\nCOMMIT\n' AS existing_stdout_ok \gset")
print(r"""\if :existing_stdout_ok
SELECT 'PSQL_EXISTING_SEAL_STDOUT=PASS';
\else
DO $$ BEGIN RAISE EXCEPTION 'existing seal stdout mismatch'; END $$;
\endif""")

placeholder = '0' * 64
verify = subprocess.run(['bash','-c','source "$1"; reddit_oauth_atomic_verify_sql "$2" "$3" "$4" "$5" "$6" "$7"',
                         'fixture',str(formatter),query,attempt,key,plan,manifest,placeholder],check=True,capture_output=True,text=True).stdout
verify_expression = 'replace(' + render_expression(verify) + ", '" + placeholder + "', :'fixture_seal')"
print(r"\o /tmp/fixture-verify.sql")
print('SELECT ' + verify_expression + ';')
print(r"\o")
print(r'''\! psql -X -v ON_ERROR_STOP=1 -At -d test_reddit_oauth_catalog -c "$(cat /tmp/fixture-verify.sql)" > /tmp/fixture-verify.out''')
print(r"SELECT pg_read_file('/tmp/fixture-verify.out') = E'BEGIN\nSET\nSET\nSET\nLOCK TABLE\nLOCK TABLE\nLOCK TABLE\nDO\nDO\nCOMMIT\nverified\n' AS stdout_ok \gset")
print(r"""\if :stdout_ok
SELECT 'PSQL_VERIFY_STDOUT=PASS';
\else
DO $$ BEGIN RAISE EXCEPTION 'verify stdout mismatch'; END $$;
\endif""")
