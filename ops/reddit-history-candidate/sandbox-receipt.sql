-- SANDBOX ONLY. Transactional row attribution experiment; not a host installer.
-- This fixture creates synthetic roles and tables and refuses any other database.
DO $$ BEGIN
  IF current_database() !~ '^test_reddit_receipt_[a-f0-9]{32}$' THEN
    RAISE EXCEPTION 'synthetic receipt database required';
  END IF;
END $$;
CREATE ROLE fixture_receipt_owner NOLOGIN NOBYPASSRLS;
CREATE ROLE fixture_reddit_writer NOLOGIN NOBYPASSRLS;
CREATE ROLE fixture_reddit_repair NOLOGIN NOBYPASSRLS;
CREATE ROLE fixture_other_writer NOLOGIN NOBYPASSRLS;
CREATE SCHEMA receipt_fixture AUTHORIZATION fixture_receipt_owner;
CREATE SCHEMA data_fixture;
CREATE TABLE data_fixture.source_items (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_id uuid NOT NULL,
  source_binding_id uuid NOT NULL, provider_key text NOT NULL, published_at timestamptz NOT NULL
);
CREATE TABLE data_fixture.feed_items (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_id uuid NOT NULL,
  source_binding_id uuid NOT NULL, provider_key text NOT NULL, published_at timestamptz NOT NULL,
  source_item_id uuid NOT NULL REFERENCES data_fixture.source_items(id)
);
GRANT USAGE ON SCHEMA data_fixture TO fixture_reddit_writer, fixture_reddit_repair, fixture_other_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA data_fixture TO fixture_reddit_writer, fixture_reddit_repair, fixture_other_writer;
SET ROLE fixture_receipt_owner;
CREATE TABLE receipt_fixture.admissions (
  attempt_id uuid PRIMARY KEY, writer_oid oid NOT NULL,
  tenant_id uuid NOT NULL, workspace_id uuid NOT NULL, binding_id uuid NOT NULL,
  day date NOT NULL
);
-- Retain writer identities after closure: a closed known writer must fail,
-- not become an unobserved writer. The host must still prove role closure.
CREATE TABLE receipt_fixture.writers (
  writer_oid oid PRIMARY KEY, active_attempt uuid REFERENCES receipt_fixture.admissions(attempt_id)
);
CREATE TABLE receipt_fixture.events (
  attempt_id uuid NOT NULL REFERENCES receipt_fixture.admissions(attempt_id),
  kind text NOT NULL CHECK (kind IN ('source','feed')),
  item_id uuid NOT NULL, source_item_id uuid, transaction_id bigint NOT NULL,
  PRIMARY KEY (attempt_id,kind,item_id)
);
REVOKE ALL ON SCHEMA receipt_fixture FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA receipt_fixture FROM PUBLIC;
CREATE FUNCTION receipt_fixture.capture() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE admission receipt_fixture.admissions%ROWTYPE; kind text; source_id uuid; active_id uuid; writer_id oid;
BEGIN
  writer_id := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = session_user);
  SELECT w.active_attempt INTO active_id FROM receipt_fixture.writers w
    WHERE w.writer_oid = writer_id FOR SHARE;
  IF NOT FOUND THEN RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; END IF;
  IF active_id IS NULL THEN RAISE EXCEPTION 'historical writer has no active admission'; END IF;
  SELECT a.* INTO admission FROM receipt_fixture.admissions a
    WHERE a.writer_oid = writer_id AND a.attempt_id = active_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'historical admission mismatch'; END IF;
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'historical writer is insert only'; END IF;
  IF NEW.tenant_id <> admission.tenant_id OR NEW.workspace_id <> admission.workspace_id OR
     NEW.source_binding_id <> admission.binding_id OR NEW.provider_key <> 'reddit' OR
     NEW.published_at < (admission.day::timestamp AT TIME ZONE 'UTC') OR
     NEW.published_at >= ((admission.day + 1)::timestamp AT TIME ZONE 'UTC') THEN
    RAISE EXCEPTION 'historical write outside admission';
  END IF;
  IF TG_TABLE_NAME = 'source_items' THEN kind := 'source'; source_id := NULL;
  ELSIF TG_TABLE_NAME = 'feed_items' THEN kind := 'feed'; source_id := NEW.source_item_id;
  ELSE RAISE EXCEPTION 'unexpected receipt table'; END IF;
  INSERT INTO receipt_fixture.events(attempt_id,kind,item_id,source_item_id,transaction_id)
    VALUES (admission.attempt_id,kind,NEW.id,source_id,txid_current());
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION receipt_fixture.capture() FROM PUBLIC;
RESET ROLE;
CREATE TRIGGER source_receipt BEFORE INSERT OR UPDATE OR DELETE ON data_fixture.source_items
  FOR EACH ROW EXECUTE FUNCTION receipt_fixture.capture();
CREATE TRIGGER feed_receipt BEFORE INSERT OR UPDATE OR DELETE ON data_fixture.feed_items
  FOR EACH ROW EXECUTE FUNCTION receipt_fixture.capture();
-- Only the synthetic receipt owner can validate. A production equivalent would
-- need independently reviewed owner/role custody and a native router binding.
GRANT USAGE ON SCHEMA data_fixture TO fixture_receipt_owner;
GRANT SELECT ON ALL TABLES IN SCHEMA data_fixture TO fixture_receipt_owner;
SET ROLE fixture_receipt_owner;
CREATE FUNCTION receipt_fixture.prove(p_attempt uuid, p_source integer, p_feed integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT p_source >= 0 AND p_feed >= 0 AND p_source + p_feed > 0
    AND (SELECT count(*) FROM receipt_fixture.events e WHERE e.attempt_id=a.attempt_id AND e.kind='source')=p_source
    AND (SELECT count(*) FROM receipt_fixture.events e WHERE e.attempt_id=a.attempt_id AND e.kind='feed')=p_feed
    AND (SELECT count(DISTINCT e.transaction_id) FROM receipt_fixture.events e WHERE e.attempt_id=a.attempt_id)=1
    AND NOT EXISTS (
      SELECT 1 FROM receipt_fixture.events e
      LEFT JOIN data_fixture.source_items s ON s.id=CASE WHEN e.kind='source' THEN e.item_id ELSE e.source_item_id END
      LEFT JOIN data_fixture.feed_items f ON e.kind='feed' AND f.id=e.item_id
      WHERE e.attempt_id=a.attempt_id AND (
        s.id IS NULL OR s.tenant_id<>a.tenant_id OR s.workspace_id<>a.workspace_id OR
        s.source_binding_id<>a.binding_id OR s.provider_key<>'reddit' OR
        s.published_at < (a.day::timestamp AT TIME ZONE 'UTC') OR
        s.published_at >= ((a.day+1)::timestamp AT TIME ZONE 'UTC') OR
        (e.kind='feed' AND (f.id IS NULL OR f.source_item_id<>s.id OR f.tenant_id<>a.tenant_id OR
          f.workspace_id<>a.workspace_id OR f.source_binding_id<>a.binding_id OR f.provider_key<>'reddit' OR
          f.published_at<>s.published_at))
      ))
  FROM receipt_fixture.admissions a WHERE a.attempt_id=p_attempt
$$;
REVOKE ALL ON FUNCTION receipt_fixture.prove(uuid,integer,integer) FROM PUBLIC;
RESET ROLE;
