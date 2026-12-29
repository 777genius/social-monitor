\set ON_ERROR_STOP on
INSERT INTO receipt_fixture.admissions VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', (SELECT oid FROM pg_roles WHERE rolname='fixture_reddit_writer'),
  '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333','2026-12-19');
INSERT INTO receipt_fixture.writers SELECT writer_oid,attempt_id FROM receipt_fixture.admissions
  WHERE attempt_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
-- Another writer changes the same global and even provider-scoped counts.
SET SESSION AUTHORIZATION fixture_other_writer;
INSERT INTO data_fixture.source_items VALUES
 ('44444444-4444-4444-8444-444444444444','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF receipt_fixture.prove('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',1,0) IS DISTINCT FROM false OR
     receipt_fixture.prove('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',0,0) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'unrelated or empty write was accepted'; END IF;
END $$;
-- A transaction rolled back after both writes cannot leave a receipt.
SET SESSION AUTHORIZATION fixture_reddit_writer;
BEGIN;
INSERT INTO data_fixture.source_items VALUES
 ('55555555-5555-4555-8555-555555555555','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
INSERT INTO data_fixture.feed_items VALUES
 ('66666666-6666-4666-8666-666666666666','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z','55555555-5555-4555-8555-555555555555');
ROLLBACK;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF receipt_fixture.prove('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',1,1) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'rolled-back write was accepted'; END IF;
END $$;
-- The collector cannot forge or read the protected event log.
SET SESSION AUTHORIZATION fixture_reddit_writer;
DO $$ BEGIN
  BEGIN PERFORM * FROM receipt_fixture.events; RAISE EXCEPTION 'event log readable';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO receipt_fixture.events VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','source','55555555-5555-4555-8555-555555555555',NULL,1);
    RAISE EXCEPTION 'event log writable'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO data_fixture.source_items VALUES
   ('77777777-7777-4777-8777-777777777777','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','rss','2026-12-19 12:00Z');
    RAISE EXCEPTION 'cross-provider write accepted'; EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'historical write outside admission' THEN RAISE; END IF; END;
END $$;
BEGIN;
INSERT INTO data_fixture.source_items VALUES
 ('55555555-5555-4555-8555-555555555555','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
INSERT INTO data_fixture.feed_items VALUES
 ('66666666-6666-4666-8666-666666666666','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z','55555555-5555-4555-8555-555555555555');
COMMIT;
DO $$ BEGIN
  BEGIN UPDATE data_fixture.source_items SET provider_key='rss' WHERE id='55555555-5555-4555-8555-555555555555';
    RAISE EXCEPTION 'update accepted'; EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'historical writer is insert only' THEN RAISE; END IF; END;
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF receipt_fixture.prove('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',1,1) IS DISTINCT FROM true OR
     receipt_fixture.prove('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',2,1) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'committed receipt attribution mismatch'; END IF;
END $$;
-- A concurrent writer cannot silently replace the scoped data after commit.
SET SESSION AUTHORIZATION fixture_other_writer;
UPDATE data_fixture.source_items SET provider_key='rss' WHERE id='55555555-5555-4555-8555-555555555555';
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF receipt_fixture.prove('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',1,1) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'changed scoped source was accepted'; END IF;
END $$;
SET SESSION AUTHORIZATION fixture_other_writer;
UPDATE data_fixture.source_items SET provider_key='reddit' WHERE id='55555555-5555-4555-8555-555555555555';
RESET SESSION AUTHORIZATION;
-- Additional commits under the same admission cannot masquerade as one atomic run.
SET SESSION AUTHORIZATION fixture_reddit_writer;
INSERT INTO data_fixture.source_items VALUES
 ('88888888-8888-4888-8888-888888888888','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF receipt_fixture.prove('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',2,1) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'multiple transactions accepted'; END IF;
END $$;
-- A feed-only repair may reference an existing source in exactly this scope.
INSERT INTO receipt_fixture.admissions VALUES (
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', (SELECT oid FROM pg_roles WHERE rolname='fixture_reddit_repair'),
  '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333','2026-12-19');
INSERT INTO receipt_fixture.writers SELECT writer_oid,attempt_id FROM receipt_fixture.admissions
  WHERE attempt_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
SET SESSION AUTHORIZATION fixture_reddit_repair;
INSERT INTO data_fixture.feed_items VALUES
 ('99999999-9999-4999-8999-999999999999','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z','44444444-4444-4444-8444-444444444444');
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF receipt_fixture.prove('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',0,1) IS DISTINCT FROM true OR
     receipt_fixture.prove('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',1,1) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'feed-only repair attribution mismatch'; END IF;
END $$;
-- A closed writer remains fenced; the same role can later receive a new
-- admission while the old attempt remains independently verifiable.
UPDATE receipt_fixture.writers SET active_attempt=NULL
  WHERE writer_oid=(SELECT oid FROM pg_roles WHERE rolname='fixture_reddit_repair');
SET SESSION AUTHORIZATION fixture_reddit_repair;
DO $$ BEGIN
  BEGIN INSERT INTO data_fixture.source_items VALUES
    ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
    RAISE EXCEPTION 'closed writer accepted'; EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'historical writer has no active admission' THEN RAISE; END IF; END;
END $$;
RESET SESSION AUTHORIZATION;
INSERT INTO receipt_fixture.admissions VALUES (
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc', (SELECT oid FROM pg_roles WHERE rolname='fixture_reddit_repair'),
  '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333','2026-12-19');
UPDATE receipt_fixture.writers SET active_attempt='cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  WHERE writer_oid=(SELECT oid FROM pg_roles WHERE rolname='fixture_reddit_repair');
SET SESSION AUTHORIZATION fixture_reddit_repair;
INSERT INTO data_fixture.source_items VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF receipt_fixture.prove('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',0,1) IS DISTINCT FROM true OR
     receipt_fixture.prove('cccccccc-cccc-4ccc-8ccc-cccccccccccc',1,0) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'role reuse corrupted independent receipts'; END IF;
END $$;
-- A pointer to a different writer's admission must fail closed.
INSERT INTO receipt_fixture.admissions VALUES (
  'dddddddd-dddd-4ddd-8ddd-dddddddddddd', (SELECT oid FROM pg_roles WHERE rolname='fixture_other_writer'),
  '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333','2026-12-19');
UPDATE receipt_fixture.writers SET active_attempt='dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  WHERE writer_oid=(SELECT oid FROM pg_roles WHERE rolname='fixture_reddit_repair');
SET SESSION AUTHORIZATION fixture_reddit_repair;
DO $$ BEGIN
  BEGIN INSERT INTO data_fixture.source_items VALUES
    ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','reddit','2026-12-19 12:00Z');
    RAISE EXCEPTION 'foreign admission accepted'; EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'historical admission mismatch' THEN RAISE; END IF; END;
END $$;
RESET SESSION AUTHORIZATION;
