-- VERSIONED CANDIDATE ONLY. Requires reviewed deployment and a privileged host registrar.
-- Execute on an isolated database for tests; no runtime code installs this migration.
BEGIN;
CREATE ROLE social_monitor_oauth_receipt_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE SCHEMA social_monitor_oauth_receipt AUTHORIZATION social_monitor_oauth_receipt_owner;
REVOKE ALL ON SCHEMA social_monitor_oauth_receipt FROM PUBLIC;
GRANT USAGE ON SCHEMA social_monitor_oauth_receipt TO social_monitor_collection_v2;
SET ROLE social_monitor_oauth_receipt_owner;
CREATE TABLE social_monitor_oauth_receipt.admissions (
 attempt_id text PRIMARY KEY CHECK(attempt_id ~ '^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'),
 writer_oid oid NOT NULL, manifest_sha256 text NOT NULL CHECK(manifest_sha256 ~ '^[a-f0-9]{64}$'),
 partition_key text NOT NULL UNIQUE CHECK(partition_key ~ '^[a-f0-9]{64}$'), plan_sha256 text NOT NULL CHECK(plan_sha256 ~ '^[a-f0-9]{64}$'),
 tenant_id uuid NOT NULL, workspace_id uuid NOT NULL, interest_id uuid NOT NULL, binding_id uuid NOT NULL,
 day date NOT NULL CHECK(day < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date),
 selected_ids text[] NOT NULL CHECK(cardinality(selected_ids) BETWEEN 1 AND 100));
CREATE TABLE social_monitor_oauth_receipt.active_writer (writer_oid oid PRIMARY KEY,attempt_id text UNIQUE REFERENCES social_monitor_oauth_receipt.admissions);
CREATE TABLE social_monitor_oauth_receipt.effects (
 attempt_id text NOT NULL REFERENCES social_monitor_oauth_receipt.admissions,
 transaction_id bigint NOT NULL, kind text NOT NULL CHECK(kind IN ('source','feed','baseline')),
 item_id uuid NOT NULL, parent_id uuid, row_sha256 text NOT NULL,
 PRIMARY KEY(attempt_id,kind,item_id));
CREATE TABLE social_monitor_oauth_receipt.commits (
 attempt_id text PRIMARY KEY REFERENCES social_monitor_oauth_receipt.admissions,transaction_id bigint NOT NULL,
 selected integer NOT NULL, already_present integer NOT NULL, inserted integer NOT NULL, repaired integer NOT NULL,
 projected integer NOT NULL,baseline integer NOT NULL,committed_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE social_monitor_oauth_receipt.completions (
 attempt_id text PRIMARY KEY REFERENCES social_monitor_oauth_receipt.admissions,
 kind text NOT NULL CHECK(kind IN ('WRITES','NO_WRITES')),
 seal_sha256 text NOT NULL CHECK(seal_sha256 ~ '^[a-f0-9]{64}$'), sealed_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE FUNCTION social_monitor_oauth_receipt.capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE a social_monitor_oauth_receipt.admissions%ROWTYPE; active_id text; writer oid; kind text; parent uuid;
BEGIN
 SELECT oid INTO writer FROM pg_roles WHERE rolname=session_user;
 SELECT attempt_id INTO active_id FROM social_monitor_oauth_receipt.active_writer WHERE writer_oid=writer FOR SHARE;
 IF NOT FOUND OR active_id IS NULL THEN RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END; END IF;
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'OAuth admitted writer is insert-only'; END IF;
 SELECT * INTO STRICT a FROM social_monitor_oauth_receipt.admissions WHERE attempt_id=active_id AND writer_oid=writer;
 IF NEW.tenant_id<>a.tenant_id OR NEW.workspace_id<>a.workspace_id THEN RAISE EXCEPTION 'OAuth effect scope mismatch'; END IF;
 IF TG_TABLE_NAME='source_items' THEN
   kind:='source'; parent:=NULL;
   IF NEW.provider_key<>'reddit' OR NEW.source_binding_id<>a.binding_id OR NOT NEW.provider_item_id=ANY(a.selected_ids)
     OR NEW.published_at < (a.day::timestamp AT TIME ZONE 'UTC') OR NEW.published_at >= ((a.day+1)::timestamp AT TIME ZONE 'UTC')
   THEN RAISE EXCEPTION 'OAuth source outside admission'; END IF;
 ELSIF TG_TABLE_NAME='feed_items' THEN
   kind:='feed'; parent:=NEW.source_item_id;
   IF NEW.provider_key<>'reddit' OR NEW.source_binding_id<>a.binding_id OR NEW.interest_id<>a.interest_id
     OR NEW.published_at < (a.day::timestamp AT TIME ZONE 'UTC') OR NEW.published_at >= ((a.day+1)::timestamp AT TIME ZONE 'UTC')
   THEN RAISE EXCEPTION 'OAuth feed outside admission'; END IF;
 ELSIF TG_TABLE_NAME='feed_signal_baseline_samples' THEN
   kind:='baseline'; parent:=NEW.feed_item_id;
   IF NEW.interest_id<>a.interest_id OR NEW.provider_key<>'reddit' OR NOT EXISTS
     (SELECT 1 FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=active_id AND e.transaction_id=txid_current() AND e.kind='feed' AND e.item_id=parent)
   THEN RAISE EXCEPTION 'OAuth baseline outside admitted feed'; END IF;
 ELSE RAISE EXCEPTION 'unexpected OAuth effect table'; END IF;
 INSERT INTO social_monitor_oauth_receipt.effects VALUES(active_id,txid_current(),kind,NEW.id,parent,
   encode(sha256(convert_to(to_jsonb(NEW)::text,'UTF8')),'hex'));
 RETURN NEW;
END $$;
CREATE FUNCTION social_monitor_oauth_receipt.finish(p_attempt text,p_partition text,p_plan text,p_selected integer,
 p_already integer,p_inserted integer,p_repaired integer,p_projected integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a social_monitor_oauth_receipt.admissions%ROWTYPE; writer oid; n_source integer; n_feed integer; n_baseline integer;
BEGIN
 IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
   JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid
   JOIN pg_namespace pn ON pn.oid=p.pronamespace JOIN pg_roles o ON o.oid=p.proowner
   WHERE n.nspname='public' AND c.relname IN ('source_items','feed_items','feed_signal_baseline_samples')
   AND c.relkind='r' AND NOT c.relispartition AND t.tgname='social_monitor_oauth_effect'
   AND t.tgenabled='A' AND t.tgtype=29 AND NOT t.tgisinternal AND t.tgnargs=0 AND t.tgqual IS NULL
   AND pn.nspname='social_monitor_oauth_receipt' AND p.proname='capture' AND p.prosecdef
   AND p.proconfig @> ARRAY['search_path=pg_catalog','TimeZone=UTC']::text[] AND cardinality(p.proconfig)=2 AND o.rolname='social_monitor_oauth_receipt_owner'
   AND NOT o.rolcanlogin AND NOT o.rolsuper AND NOT o.rolcreaterole AND NOT o.rolbypassrls
   AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='01899b7032a534a9e53190544745d48d58e1d00a102f461c1ec66c470c7bb56b')<>3
 THEN RAISE EXCEPTION 'OAuth receipt guards unavailable'; END IF;
 SELECT oid INTO writer FROM pg_roles WHERE rolname=session_user;
 SELECT ad.* INTO STRICT a FROM social_monitor_oauth_receipt.admissions ad JOIN social_monitor_oauth_receipt.active_writer w
   ON w.writer_oid=ad.writer_oid AND w.attempt_id=ad.attempt_id WHERE ad.attempt_id=p_attempt AND ad.writer_oid=writer FOR SHARE OF w;
 IF a.partition_key<>p_partition OR a.plan_sha256<>p_plan OR p_selected<>cardinality(a.selected_ids)
   OR p_already<0 OR p_inserted<0 OR p_repaired<0 OR p_projected<0 OR p_already+p_projected<>p_selected
   OR p_inserted+p_repaired<>p_projected OR current_setting('social_monitor.tenant_id',true) IS DISTINCT FROM a.tenant_id::text
   OR current_setting('social_monitor.workspace_id',true) IS DISTINCT FROM a.workspace_id::text OR current_setting('social_monitor.system_access',true) IS DISTINCT FROM 'false'
 THEN RAISE EXCEPTION 'OAuth receipt identity or counts mismatch'; END IF;
 IF EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.effects WHERE attempt_id=p_attempt AND transaction_id<>txid_current())
 THEN RAISE EXCEPTION 'OAuth effects span transactions'; END IF;
 SELECT count(*) FILTER(WHERE kind='source'),count(*) FILTER(WHERE kind='feed'),count(*) FILTER(WHERE kind='baseline')
   INTO n_source,n_feed,n_baseline FROM social_monitor_oauth_receipt.effects WHERE attempt_id=p_attempt AND transaction_id=txid_current();
 IF n_source<>p_inserted OR n_feed<>p_projected OR n_baseline<>n_feed OR EXISTS(
   SELECT 1 FROM social_monitor_oauth_receipt.effects f WHERE f.attempt_id=p_attempt AND f.kind='feed'
   AND NOT EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.effects b WHERE b.attempt_id=p_attempt
     AND b.kind='baseline' AND b.parent_id=f.item_id))
 THEN RAISE EXCEPTION 'OAuth effect counts mismatch'; END IF;
 INSERT INTO social_monitor_oauth_receipt.commits(attempt_id,transaction_id,selected,already_present,inserted,repaired,projected,baseline)
 VALUES(p_attempt,txid_current(),p_selected,p_already,p_inserted,p_repaired,p_projected,n_baseline);
END $$;
-- The host must verify current rows, guard and closure before sealing. Subsequent
-- legitimate row updates must not change this immutable receipt metadata.
CREATE FUNCTION social_monitor_oauth_receipt.completion_digest(p_attempt text,p_manifest text,p_partition text,p_plan text)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT encode(sha256(convert_to(jsonb_build_object('version',1,'admission',to_jsonb(a),'commit',to_jsonb(c),
   'effects',COALESCE((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.kind COLLATE "C",e.item_id)
     FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id),'[]'::jsonb))::text,'UTF8')),'hex')
 FROM social_monitor_oauth_receipt.admissions a JOIN social_monitor_oauth_receipt.commits c USING(attempt_id)
 JOIN social_monitor_oauth_receipt.active_writer w ON w.writer_oid=a.writer_oid
 WHERE a.attempt_id=p_attempt AND a.manifest_sha256=p_manifest AND a.partition_key=p_partition AND a.plan_sha256=p_plan
   AND w.attempt_id IS DISTINCT FROM a.attempt_id AND c.selected=cardinality(a.selected_ids) AND c.already_present+c.projected=c.selected
   AND c.inserted+c.repaired=c.projected
   AND c.inserted=(SELECT count(*) FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND e.kind='source')
   AND c.projected=(SELECT count(*) FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND e.kind='feed')
   AND c.baseline=(SELECT count(*) FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND e.kind='baseline')
   AND NOT EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id AND e.transaction_id<>c.transaction_id)
$$;
CREATE FUNCTION social_monitor_oauth_receipt.seal_completion(p_attempt text,p_manifest text,p_partition text,p_plan text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE digest text; existing text;
BEGIN
 IF EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.admissions a JOIN social_monitor_oauth_receipt.active_writer w
   ON w.writer_oid=a.writer_oid WHERE a.attempt_id=p_attempt AND w.attempt_id IS NOT NULL)
 THEN RAISE EXCEPTION 'OAuth writer admission still active'; END IF;
 digest:=social_monitor_oauth_receipt.completion_digest(p_attempt,p_manifest,p_partition,p_plan);
 IF digest IS NULL THEN RAISE EXCEPTION 'OAuth completion unavailable'; END IF;
 INSERT INTO social_monitor_oauth_receipt.completions(attempt_id,kind,seal_sha256) VALUES(p_attempt,'WRITES',digest) ON CONFLICT DO NOTHING;
 SELECT seal_sha256 INTO STRICT existing FROM social_monitor_oauth_receipt.completions WHERE attempt_id=p_attempt AND kind='WRITES';
 IF existing<>digest THEN RAISE EXCEPTION 'OAuth completion changed'; END IF;
 RETURN digest;
END $$;
CREATE FUNCTION social_monitor_oauth_receipt.verify_completion(p_attempt text,p_manifest text,p_partition text,p_plan text,p_seal text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.completions c WHERE c.attempt_id=p_attempt AND c.kind='WRITES' AND c.seal_sha256=p_seal
   AND c.seal_sha256=social_monitor_oauth_receipt.completion_digest(p_attempt,p_manifest,p_partition,p_plan))
$$;
-- Only after native closure and exact trigger/privilege verification: no receipt
-- plus zero committed effects proves that this admitted writer changed no guarded rows.
CREATE FUNCTION social_monitor_oauth_receipt.no_write_digest(p_attempt text,p_manifest text,p_partition text,p_plan text)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT encode(sha256(convert_to(jsonb_build_object('version',1,'kind','NO_WRITES','admission',to_jsonb(a))::text,'UTF8')),'hex')
 FROM social_monitor_oauth_receipt.admissions a JOIN social_monitor_oauth_receipt.active_writer w ON w.writer_oid=a.writer_oid
 WHERE a.attempt_id=p_attempt AND a.manifest_sha256=p_manifest AND a.partition_key=p_partition AND a.plan_sha256=p_plan
   AND w.attempt_id IS DISTINCT FROM a.attempt_id
   AND NOT EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.commits c WHERE c.attempt_id=a.attempt_id)
   AND NOT EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.effects e WHERE e.attempt_id=a.attempt_id)
$$;
CREATE FUNCTION social_monitor_oauth_receipt.seal_no_write(p_attempt text,p_manifest text,p_partition text,p_plan text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE digest text; existing text;
BEGIN
 IF EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.admissions a JOIN social_monitor_oauth_receipt.active_writer w
   ON w.writer_oid=a.writer_oid WHERE a.attempt_id=p_attempt AND w.attempt_id IS NOT NULL)
 THEN RAISE EXCEPTION 'OAuth writer admission still active'; END IF;
 digest:=social_monitor_oauth_receipt.no_write_digest(p_attempt,p_manifest,p_partition,p_plan);
 IF digest IS NULL THEN RAISE EXCEPTION 'OAuth no-write evidence unavailable'; END IF;
 INSERT INTO social_monitor_oauth_receipt.completions(attempt_id,kind,seal_sha256) VALUES(p_attempt,'NO_WRITES',digest) ON CONFLICT DO NOTHING;
 SELECT seal_sha256 INTO STRICT existing FROM social_monitor_oauth_receipt.completions WHERE attempt_id=p_attempt AND kind='NO_WRITES';
 IF existing<>digest THEN RAISE EXCEPTION 'OAuth no-write evidence changed'; END IF;
 RETURN digest;
END $$;
CREATE FUNCTION social_monitor_oauth_receipt.verify_no_write(p_attempt text,p_manifest text,p_partition text,p_plan text,p_seal text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT EXISTS(SELECT 1 FROM social_monitor_oauth_receipt.completions c WHERE c.attempt_id=p_attempt AND c.kind='NO_WRITES'
   AND c.seal_sha256=p_seal AND c.seal_sha256=social_monitor_oauth_receipt.no_write_digest(p_attempt,p_manifest,p_partition,p_plan))
$$;
-- Owner-only registrar, called by the native host while its fence lock is held.
CREATE FUNCTION social_monitor_oauth_receipt.register_admission(p_attempt text,p_manifest text,p_partition text,p_plan text,
 p_tenant uuid,p_workspace uuid,p_interest uuid,p_binding uuid,p_day date,p_ids text[]) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE writer oid;
BEGIN
 SELECT oid INTO STRICT writer FROM pg_roles WHERE rolname='social_monitor_collection_v2'
   AND NOT rolcanlogin AND rolvaliduntil<=clock_timestamp() AND NOT rolsuper AND NOT rolbypassrls
   AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication;
 IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usesysid=writer) OR cardinality(p_ids) NOT BETWEEN 1 AND 100
   OR EXISTS(SELECT 1 FROM unnest(p_ids) x WHERE x !~ '^reddit:t3_[a-z0-9]{4,12}$')
   OR cardinality(p_ids)<>(SELECT count(DISTINCT x) FROM unnest(p_ids) x)
 THEN RAISE EXCEPTION 'OAuth registrar refused'; END IF;
 INSERT INTO social_monitor_oauth_receipt.admissions VALUES(p_attempt,writer,p_manifest,p_partition,p_plan,
   p_tenant,p_workspace,p_interest,p_binding,p_day,p_ids);
 INSERT INTO social_monitor_oauth_receipt.active_writer VALUES(writer,p_attempt)
   ON CONFLICT(writer_oid) DO UPDATE SET attempt_id=EXCLUDED.attempt_id
   WHERE social_monitor_oauth_receipt.active_writer.attempt_id IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'OAuth writer already admitted'; END IF;
 RETURN 'registered';
END $$;
-- Owner-only. Host must first prove NOLOGIN, terminated sessions and container absence.
-- UPDATE waits for any transaction holding the active-writer row FOR SHARE.
CREATE FUNCTION social_monitor_oauth_receipt.close_admission(p_attempt text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 UPDATE social_monitor_oauth_receipt.active_writer SET attempt_id=NULL WHERE attempt_id=p_attempt;
 IF NOT FOUND THEN RAISE EXCEPTION 'OAuth admission is not active'; END IF;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA social_monitor_oauth_receipt FROM PUBLIC,social_monitor_collection_v2;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA social_monitor_oauth_receipt FROM PUBLIC;
GRANT EXECUTE ON FUNCTION social_monitor_oauth_receipt.finish(text,text,text,integer,integer,integer,integer,integer) TO social_monitor_collection_v2;
RESET ROLE;
CREATE TRIGGER social_monitor_oauth_effect AFTER INSERT OR UPDATE OR DELETE ON public.source_items FOR EACH ROW EXECUTE FUNCTION social_monitor_oauth_receipt.capture();
CREATE TRIGGER social_monitor_oauth_effect AFTER INSERT OR UPDATE OR DELETE ON public.feed_items FOR EACH ROW EXECUTE FUNCTION social_monitor_oauth_receipt.capture();
CREATE TRIGGER social_monitor_oauth_effect AFTER INSERT OR UPDATE OR DELETE ON public.feed_signal_baseline_samples FOR EACH ROW EXECUTE FUNCTION social_monitor_oauth_receipt.capture();
ALTER TABLE public.source_items ENABLE ALWAYS TRIGGER social_monitor_oauth_effect;
ALTER TABLE public.feed_items ENABLE ALWAYS TRIGGER social_monitor_oauth_effect;
ALTER TABLE public.feed_signal_baseline_samples ENABLE ALWAYS TRIGGER social_monitor_oauth_effect;
COMMIT;
