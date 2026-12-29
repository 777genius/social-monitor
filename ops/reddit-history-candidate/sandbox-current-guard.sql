-- SANDBOX ONLY: model the observed native guard and its ALWAYS triggers.
-- The production role name is replaced by a synthetic role; no host is changed.
DO $$ BEGIN
  IF current_database() !~ '^test_reddit_receipt_[a-f0-9]{32}$' THEN
    RAISE EXCEPTION 'synthetic receipt database required';
  END IF;
END $$;
CREATE FUNCTION data_fixture.current_guard() RETURNS trigger LANGUAGE plpgsql SET search_path TO 'pg_catalog' AS $$
BEGIN
  IF TG_NARGS <> 1 OR TG_ARGV[0] !~ '^[1-9][0-9]{0,9}$'
     OR SESSION_USER <> 'fixture_reddit_repair'
     OR SESSION_USER::pg_catalog.regrole::pg_catalog.oid <> TG_ARGV[0]::pg_catalog.oid
  THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'current source writer excluded';
  END IF;
  IF TG_LEVEL = 'STATEMENT' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE role_oid oid; name text; BEGIN
  SELECT oid INTO STRICT role_oid FROM pg_roles WHERE rolname='fixture_reddit_repair';
  FOREACH name IN ARRAY ARRAY['source_items','feed_items'] LOOP
    EXECUTE format('CREATE TRIGGER social_monitor_current_source_rows BEFORE INSERT OR DELETE OR UPDATE ON data_fixture.%I FOR EACH ROW EXECUTE FUNCTION data_fixture.current_guard(%L)',name,role_oid::text);
    EXECUTE format('CREATE TRIGGER social_monitor_current_source_truncate BEFORE TRUNCATE ON data_fixture.%I FOR EACH STATEMENT EXECUTE FUNCTION data_fixture.current_guard(%L)',name,role_oid::text);
    EXECUTE format('ALTER TABLE data_fixture.%I ENABLE ALWAYS TRIGGER social_monitor_current_source_rows',name);
    EXECUTE format('ALTER TABLE data_fixture.%I ENABLE ALWAYS TRIGGER social_monitor_current_source_truncate',name);
  END LOOP;
END $$;
-- Previous adversarial fixture left a deliberately mismatched admission.
UPDATE receipt_fixture.writers SET active_attempt='cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  WHERE writer_oid=(SELECT oid FROM pg_roles WHERE rolname='fixture_reddit_repair');
SET SESSION AUTHORIZATION fixture_reddit_repair;
INSERT INTO data_fixture.source_items VALUES
 ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM receipt_fixture.events WHERE attempt_id='cccccccc-cccc-4ccc-8ccc-cccccccccccc'
                 AND item_id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee') THEN
    RAISE EXCEPTION 'native and receipt row guards did not compose'; END IF;
END $$;
SET SESSION AUTHORIZATION fixture_other_writer;
DO $$ BEGIN
  BEGIN INSERT INTO data_fixture.source_items VALUES
   ('ffffffff-ffff-4fff-8fff-ffffffffffff','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
    RAISE EXCEPTION 'different login passed native guard'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
-- Native ALWAYS triggers still reject an administrator with replica mode.
SET session_replication_role=replica;
DO $$ BEGIN
  BEGIN INSERT INTO data_fixture.source_items VALUES
   ('ffffffff-ffff-4fff-8fff-ffffffffffff','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
    RAISE EXCEPTION 'replica mode bypassed native guard'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
DO $$ BEGIN
  BEGIN TRUNCATE data_fixture.feed_items;
    RAISE EXCEPTION 'replica mode bypassed native truncate guard'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET session_replication_role;
