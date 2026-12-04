-- @social-monitor-forward-migration
-- Narrow READ COMMITTED admission. VOLATILE commands take a fresh statement
-- snapshot after locking mutable authority; a pre-lock Serializable snapshot
-- cannot prove current source/ACL state. No external work runs in this boundary.
BEGIN;
SET LOCAL ROLE social_monitor_public_schema_owner;
GRANT CREATE ON SCHEMA public TO social_monitor_reader_summary_publication_owner;
RESET ROLE;
SET LOCAL ROLE social_monitor_reader_summary_publication_owner;

CREATE FUNCTION public.reader_preliminary_validate_edition(e jsonb) RETURNS text
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $fn$
DECLARE claim jsonb; citation jsonb; link jsonb; field text; canonical text;
  start_at timestamptz; end_at timestamptz;
BEGIN
  canonical:=public.reader_summary_weekly_canonical_json(e);
  IF (jsonb_typeof(e)='object' AND public.jsonb_object_length(e)=15
    AND e ?& ARRAY['schemaVersion','tenantId','workspaceId','interestId','localDay','timezone',
      'periodStartedAt','periodEndedAt','reviewerId','reviewedAt','provenance','assessment','coverage','title','claims']
    AND e->>'schemaVersion'='preliminary-summary-edition-v1'
    AND e->>'provenance'='editorially_prepared_preliminary' AND e->>'assessment'='not_jev_assessed'
    AND jsonb_typeof(e->'coverage')='object' AND public.jsonb_object_length(e->'coverage')=2
    AND e->'coverage' ?& ARRAY['status','disclosure'] AND e->'coverage'->>'status'='incomplete'
    AND jsonb_typeof(e->'coverage'->'disclosure')='string'
    AND jsonb_typeof(e->'claims')='array' AND jsonb_array_length(e->'claims') BETWEEN 1 AND 100
    AND public.reader_summary_weekly_utf16_length(e->>'title') BETWEEN 1 AND 500
    AND public.reader_summary_weekly_utf16_length(e->'coverage'->>'disclosure') BETWEEN 1 AND 2000
    AND e->>'title'=btrim(e->>'title') AND e->>'title' !~ '[[:cntrl:]]'
    AND e->'coverage'->>'disclosure'=btrim(e->'coverage'->>'disclosure')
    AND e->'coverage'->>'disclosure' !~ '[[:cntrl:]]'
    AND e->>'localDay' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND length(e->>'timezone') BETWEEN 1 AND 128
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name=e->>'timezone')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid preliminary edition' USING ERRCODE='22023';
  END IF;
  FOREACH field IN ARRAY ARRAY['schemaVersion','tenantId','workspaceId','interestId','localDay','timezone',
    'periodStartedAt','periodEndedAt','reviewerId','reviewedAt','provenance','assessment','title'] LOOP
    IF jsonb_typeof(e->field) IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'Invalid preliminary field' USING ERRCODE='22023';
    END IF;
  END LOOP;
  PERFORM (e->>'tenantId')::uuid,(e->>'workspaceId')::uuid,(e->>'interestId')::uuid,(e->>'reviewerId')::uuid;
  start_at:=(e->>'localDay')::date::timestamp AT TIME ZONE (e->>'timezone');
  end_at:=((e->>'localDay')::date+1)::timestamp AT TIME ZONE (e->>'timezone');
  IF to_char(start_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>e->>'periodStartedAt'
    OR to_char(end_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>e->>'periodEndedAt'
    OR to_char(start_at AT TIME ZONE (e->>'timezone'),'YYYY-MM-DD')<>e->>'localDay'
    OR start_at>=end_at OR to_char((e->>'reviewedAt')::timestamptz AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>e->>'reviewedAt'
    OR (e->>'reviewedAt')::timestamptz>clock_timestamp() THEN
    RAISE EXCEPTION 'Invalid preliminary day' USING ERRCODE='22023';
  END IF;
  FOR claim IN SELECT value FROM jsonb_array_elements(e->'claims') LOOP
    IF (jsonb_typeof(claim)='object' AND public.jsonb_object_length(claim)=3
      AND claim ?& ARRAY['text','citations','supportingLinks'] AND jsonb_typeof(claim->'text')='string'
      AND public.reader_summary_weekly_utf16_length(claim->>'text') BETWEEN 1 AND 4000
      AND claim->>'text'=btrim(claim->>'text') AND claim->>'text' !~ '[[:cntrl:]]'
      AND jsonb_typeof(claim->'citations')='array' AND jsonb_array_length(claim->'citations') BETWEEN 1 AND 20
      AND jsonb_typeof(claim->'supportingLinks')='array' AND jsonb_array_length(claim->'supportingLinks')<=20) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid preliminary claim' USING ERRCODE='22023';
    END IF;
    IF (SELECT count(DISTINCT jsonb_build_array(c->>'feedItemId',c->>'sourceItemId',c->>'sourceBindingId'))
      FROM jsonb_array_elements(claim->'citations') c)<>jsonb_array_length(claim->'citations')
      OR (SELECT count(DISTINCT support->>'url') FROM jsonb_array_elements(claim->'supportingLinks') support)
        <>jsonb_array_length(claim->'supportingLinks') THEN
      RAISE EXCEPTION 'Duplicate preliminary reference' USING ERRCODE='22023';
    END IF;
    FOR citation IN SELECT value FROM jsonb_array_elements(claim->'citations') LOOP
      IF (jsonb_typeof(citation)='object' AND public.jsonb_object_length(citation)=5
        AND citation ?& ARRAY['feedItemId','sourceItemId','sourceBindingId','sourceRevisionSha256','url']
        AND citation->>'sourceRevisionSha256' ~ '^[0-9a-f]{64}$'
        AND citation->>'url' ~ '^https://[^[:space:][:cntrl:]]+$' AND length(citation->>'url')<=2048) IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid preliminary citation' USING ERRCODE='22023';
      END IF;
      FOREACH field IN ARRAY ARRAY['feedItemId','sourceItemId','sourceBindingId','sourceRevisionSha256','url'] LOOP
        IF jsonb_typeof(citation->field) IS DISTINCT FROM 'string' THEN
          RAISE EXCEPTION 'Invalid preliminary citation field' USING ERRCODE='22023';
        END IF;
      END LOOP;
      PERFORM (citation->>'feedItemId')::uuid,(citation->>'sourceItemId')::uuid,(citation->>'sourceBindingId')::uuid;
    END LOOP;
    FOR link IN SELECT value FROM jsonb_array_elements(claim->'supportingLinks') LOOP
      IF (jsonb_typeof(link)='object' AND public.jsonb_object_length(link)=2 AND link ?& ARRAY['label','url']
        AND jsonb_typeof(link->'label')='string' AND jsonb_typeof(link->'url')='string'
        AND public.reader_summary_weekly_utf16_length(link->>'label') BETWEEN 1 AND 200
        AND link->>'label'=btrim(link->>'label') AND link->>'label' !~ '[[:cntrl:]]' AND length(link->>'url')<=2048
        AND link->>'url' ~ '^https://[^[:space:][:cntrl:]]+$') IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid preliminary link' USING ERRCODE='22023';
      END IF;
    END LOOP;
  END LOOP;
  RETURN encode(sha256(convert_to(canonical,'UTF8')),'hex');
END $fn$;

CREATE FUNCTION public.reader_preliminary_context(t uuid,w uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
  SELECT t IS NOT NULL AND w IS NOT NULL
    AND current_setting('social_monitor.tenant_id',true)=t::text
    AND current_setting('social_monitor.workspace_id',true)=w::text
    AND current_setting('social_monitor.system_access',true)='false'
    AND current_setting('transaction_isolation')='read committed'
    AND pg_has_role(session_user,'social_monitor_reader_summary_publication_runtime','USAGE')
    AND NOT pg_has_role(session_user,'social_monitor_reader_summary_publication_owner','SET')
    AND NOT pg_has_role(session_user,'social_monitor_public_schema_owner','SET')
$fn$;

CREATE FUNCTION public.reader_preliminary_lock_scope(t uuid,w uuid,i uuid,actor uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $fn$
BEGIN
  -- Deterministic, short locks also fence deletion and membership role changes.
  PERFORM 1 FROM public.tenants WHERE id=t FOR SHARE NOWAIT;
  PERFORM 1 FROM public.workspaces WHERE tenant_id=t AND id=w FOR SHARE NOWAIT;
  PERFORM 1 FROM public.users WHERE tenant_id=t AND id=actor FOR SHARE NOWAIT;
  PERFORM 1 FROM public.memberships WHERE tenant_id=t AND workspace_id=w AND user_id=actor FOR SHARE NOWAIT;
  -- This row serializes all import callers for the interest. No advisory lock.
  PERFORM 1 FROM public.interests WHERE tenant_id=t AND workspace_id=w AND id=i FOR UPDATE NOWAIT;
END $fn$;

CREATE FUNCTION public.reader_preliminary_lock_sources(e jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $fn$
DECLARE t uuid:=(e->>'tenantId')::uuid; w uuid:=(e->>'workspaceId')::uuid;
  sources uuid[]; bindings uuid[]; siblings integer;
BEGIN
  SELECT array_agg(DISTINCT (c->>'sourceItemId')::uuid ORDER BY (c->>'sourceItemId')::uuid),
    array_agg(DISTINCT (c->>'sourceBindingId')::uuid ORDER BY (c->>'sourceBindingId')::uuid)
  INTO sources,bindings FROM jsonb_array_elements(e->'claims') claim,
    LATERAL jsonb_array_elements(claim->'citations') c;
  PERFORM 1 FROM public.source_bindings WHERE tenant_id=t AND workspace_id=w AND id=ANY(bindings)
    ORDER BY id FOR SHARE NOWAIT;
  PERFORM 1 FROM public.source_catalog_entries c WHERE c.id IN (SELECT b.source_catalog_entry_id
    FROM public.source_bindings b WHERE b.tenant_id=t AND b.workspace_id=w AND b.id=ANY(bindings))
    ORDER BY c.id FOR SHARE NOWAIT;
  -- FOR UPDATE conflicts with FK KEY SHARE for new or moved-in projections.
  PERFORM 1 FROM public.source_items WHERE tenant_id=t AND workspace_id=w AND id=ANY(sources)
    ORDER BY id FOR UPDATE NOWAIT;
  SELECT count(*) INTO siblings FROM (SELECT 1 FROM public.feed_items WHERE tenant_id=t AND workspace_id=w
    AND source_item_id=ANY(sources) LIMIT 1001) bounded;
  IF siblings>1000 THEN RAISE EXCEPTION 'Preliminary source fanout exceeds bound' USING ERRCODE='22023'; END IF;
  -- Include all existing siblings, including other interests. An UPDATE of a
  -- sibling's status/interest need not recheck its unchanged source FK.
  PERFORM 1 FROM public.feed_items WHERE tenant_id=t AND workspace_id=w AND source_item_id=ANY(sources)
    ORDER BY id FOR UPDATE NOWAIT;
END $fn$;

CREATE FUNCTION public.reader_preliminary_receipt(p public.reader_preliminary_publications) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $fn$
  SELECT jsonb_build_object('publicationId',(p).id,'editionDigest',(p).edition_digest,
    'provenance','editorially_prepared_preliminary')
$fn$;

CREATE FUNCTION public.reader_preliminary_write(input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER VOLATILE PARALLEL UNSAFE SET search_path=pg_catalog AS $fn$
DECLARE t uuid:=(input->>'tenantId')::uuid; w uuid:=(input->>'workspaceId')::uuid;
  i uuid:=(input->>'interestId')::uuid; actor uuid:=(input->>'actorId')::uuid;
  action text:=input->>'action'; e jsonb:=input->'edition'; digest text;
  p public.reader_preliminary_publications; audit uuid; publication uuid;
BEGIN
  IF public.reader_preliminary_context(t,w) IS NOT TRUE OR actor IS NULL OR i IS NULL
    OR (action IN ('publish','reconcile','withdraw')) IS NOT TRUE THEN RETURN '{"status":"denied"}'; END IF;
  PERFORM public.reader_preliminary_lock_scope(t,w,i,actor);
  IF NOT public.reader_preliminary_authorized(t,w,i,actor,true) THEN RETURN '{"status":"denied"}'; END IF;
  IF action='withdraw' THEN
    SELECT * INTO p FROM public.reader_preliminary_publications WHERE tenant_id=t AND workspace_id=w
      AND interest_id=i AND id=(input->>'publicationId')::uuid FOR UPDATE;
    IF NOT FOUND THEN RETURN '{"status":"absent"}'; END IF;
    IF p.status='active' THEN
      UPDATE public.reader_preliminary_publications SET edition=NULL,status='withdrawn',withdrawn_at=clock_timestamp(),
        withdrawal_reason='owner_withdrawn' WHERE id=p.id;
      DELETE FROM public.reader_preliminary_publication_sources WHERE publication_id=p.id AND tenant_id=t AND workspace_id=w;
      INSERT INTO public.public_api_audit_events(id,tenant_id,workspace_id,actor_type,actor_id,action,outcome,
        reason_code,resource_type,resource_id,metadata,occurred_at) VALUES
        (gen_random_uuid(),t,w,'user',actor::text,'preliminary_publications.withdraw','allowed','owner_withdrawn',
        'preliminary_publication',p.id::text,jsonb_build_object('editionDigest',p.edition_digest),clock_timestamp());
    END IF;
    RETURN jsonb_build_object('status','withdrawn','receipt',public.reader_preliminary_receipt(p));
  END IF;
  IF (input->>'idempotencyKey' ~ '^[A-Za-z0-9._:-]{1,128}$') IS NOT TRUE THEN RETURN '{"status":"conflict"}'; END IF;
  SELECT * INTO p FROM public.reader_preliminary_publications WHERE tenant_id=t AND workspace_id=w
    AND interest_id=i AND actor_id=actor AND idempotency_key=input->>'idempotencyKey' FOR UPDATE;
  IF action='reconcile' THEN
    -- A missing receipt cannot prove an earlier timed-out call will never commit.
    IF NOT FOUND THEN RETURN '{"status":"unknown"}'; END IF;
    IF p.local_day::text IS DISTINCT FROM input->>'localDay' OR p.timezone IS DISTINCT FROM input->>'timezone'
      THEN RETURN '{"status":"unknown"}'; END IF;
    IF p.status='withdrawn' THEN
      RETURN jsonb_build_object('status','withdrawn','receipt',public.reader_preliminary_receipt(p));
    END IF;
    PERFORM public.reader_preliminary_lock_sources(p.edition);
    IF NOT public.reader_preliminary_sources_match(p.edition)
      THEN RETURN '{"status":"unavailable"}'; END IF;
    RETURN jsonb_build_object('status','committed','receipt',public.reader_preliminary_receipt(p));
  END IF;
  digest:=public.reader_preliminary_validate_edition(e);
  IF e->>'tenantId' IS DISTINCT FROM t::text OR e->>'workspaceId' IS DISTINCT FROM w::text
    OR e->>'interestId' IS DISTINCT FROM i::text OR e->>'reviewerId' IS DISTINCT FROM actor::text
    OR digest IS DISTINCT FROM input->>'digest' OR e->>'localDay' IS DISTINCT FROM input->>'localDay'
    OR e->>'timezone' IS DISTINCT FROM input->>'timezone' THEN RETURN '{"status":"conflict"}'; END IF;
  IF p.id IS NOT NULL THEN
    IF p.edition_digest<>digest THEN RETURN '{"status":"conflict"}'; END IF;
    IF p.status='withdrawn' THEN
      RETURN jsonb_build_object('status','withdrawn','receipt',public.reader_preliminary_receipt(p));
    END IF;
  END IF;
  PERFORM public.reader_preliminary_lock_sources(e);
  -- New statement snapshot after all locks: this is the admission linearization.
  IF NOT public.reader_preliminary_sources_match(e) OR NOT public.reader_preliminary_authorized(t,w,i,actor,true)
    THEN RETURN '{"status":"conflict"}'; END IF;
  IF p.id IS NOT NULL THEN
    RETURN jsonb_build_object('status','replayed','receipt',public.reader_preliminary_receipt(p));
  END IF;
  IF EXISTS (SELECT 1 FROM public.reader_preliminary_publications WHERE tenant_id=t AND workspace_id=w AND interest_id=i
    AND status='active' AND period_started_at=(e->>'periodStartedAt')::timestamptz
    AND period_ended_at=(e->>'periodEndedAt')::timestamptz) THEN RETURN '{"status":"conflict"}'; END IF;
  publication:=gen_random_uuid(); audit:=gen_random_uuid();
  INSERT INTO public.reader_preliminary_publications(id,tenant_id,workspace_id,interest_id,actor_id,local_day,timezone,
    period_started_at,period_ended_at,idempotency_key,edition_digest,edition,audit_id)
    VALUES(publication,t,w,i,actor,(e->>'localDay')::date,e->>'timezone',(e->>'periodStartedAt')::timestamptz,
      (e->>'periodEndedAt')::timestamptz,input->>'idempotencyKey',digest,e,audit) RETURNING * INTO p;
  INSERT INTO public.reader_preliminary_publication_sources
    (tenant_id,workspace_id,publication_id,feed_item_id,source_item_id,source_binding_id,source_revision_sha256)
    SELECT DISTINCT t,w,publication,(c->>'feedItemId')::uuid,(c->>'sourceItemId')::uuid,(c->>'sourceBindingId')::uuid,
      c->>'sourceRevisionSha256' FROM jsonb_array_elements(e->'claims') claim,
      LATERAL jsonb_array_elements(claim->'citations') c;
  INSERT INTO public.public_api_audit_events(id,tenant_id,workspace_id,actor_type,actor_id,action,outcome,
    reason_code,resource_type,resource_id,metadata,occurred_at) VALUES
    (audit,t,w,'user',actor::text,'preliminary_publications.publish','allowed','editorially_prepared_preliminary',
    'preliminary_publication',publication::text,jsonb_build_object('editionDigest',digest),clock_timestamp());
  RETURN jsonb_build_object('status','published','receipt',public.reader_preliminary_receipt(p));
EXCEPTION WHEN lock_not_available THEN RETURN '{"status":"unavailable"}';
  WHEN data_exception OR unique_violation THEN RETURN '{"status":"conflict"}';
END $fn$;

CREATE FUNCTION public.reader_preliminary_read(input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER VOLATILE PARALLEL UNSAFE SET search_path=pg_catalog AS $fn$
DECLARE t uuid:=(input->>'tenantId')::uuid; w uuid:=(input->>'workspaceId')::uuid;
  i uuid:=(input->>'interestId')::uuid; actor uuid:=(input->>'actorId')::uuid; result jsonb;
BEGIN
  IF public.reader_preliminary_context(t,w) IS NOT TRUE OR
    NOT public.reader_preliminary_authorized(t,w,i,actor,false) THEN RETURN '{"status":"denied"}'; END IF;
  SELECT jsonb_build_object('status','available','publicationId',p.id,'digest',p.edition_digest,
    'provenance','editorially_prepared_preliminary','edition',p.edition,'observations',(
      SELECT jsonb_agg(jsonb_build_object('tenantId',s.tenant_id,'workspaceId',s.workspace_id,'interestId',s.interest_id,
        'feedItemId',s.feed_id,'sourceItemId',s.source_id,'sourceBindingId',s.binding_id,
        'sourceTenantId',s.source_tenant_id,'sourceWorkspaceId',s.source_workspace_id,
        'sourceItemBindingId',s.source_binding_id,'sourceRevisionSha256',s.content_hash,
        'canonicalUrl',s.canonical_url,'visibility','visible','feedPublishedAt',s.published_at))
      FROM public.reader_preliminary_sources(t,w,i,ARRAY(SELECT r.feed_item_id
        FROM public.reader_preliminary_publication_sources r WHERE r.tenant_id=t AND r.workspace_id=w
          AND r.publication_id=p.id)) s)) INTO result
  FROM public.reader_preliminary_publications p WHERE p.tenant_id=t AND p.workspace_id=w AND p.interest_id=i
    AND p.status='active'
    AND ((input->>'publicationId' IS NOT NULL AND p.id=(input->>'publicationId')::uuid)
      OR (input->>'publicationId' IS NULL AND p.local_day=(input->>'localDay')::date AND p.timezone=input->>'timezone'))
    AND public.reader_preliminary_sources_match(p.edition)
    AND public.reader_preliminary_authorized(t,w,i,actor,false);
  RETURN COALESCE(result,'{"status":"absent"}'::jsonb);
END $fn$;

-- Executed independently of source writers, so an old Serializable writer's
-- snapshot cannot hide a newly admitted edition from erasure. One bounded page
-- per existing cleanup tick; no one-minute deletion SLA is implied.
CREATE FUNCTION public.reader_preliminary_cleanup(after_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER VOLATILE PARALLEL UNSAFE SET search_path=pg_catalog AS $fn$
DECLARE p public.reader_preliminary_publications; scanned integer:=0; erased integer:=0;
  last_id uuid; reason text;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed'
    OR current_setting('social_monitor.system_access',true) IS DISTINCT FROM 'true'
    OR NOT pg_has_role(session_user,'social_monitor_tenant_system_runtime','USAGE')
    OR pg_has_role(session_user,'social_monitor_reader_summary_publication_owner','SET')
    OR pg_has_role(session_user,'social_monitor_public_schema_owner','SET') THEN
    RAISE EXCEPTION 'Preliminary cleanup scope denied' USING ERRCODE='42501';
  END IF;
  FOR p IN SELECT * FROM public.reader_preliminary_publications WHERE status='active'
    AND (after_id IS NULL OR id>after_id) ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED LOOP
    scanned:=scanned+1; last_id:=p.id;
    reason:=CASE WHEN NOT public.reader_preliminary_sources_match(p.edition) THEN 'source_changed' ELSE NULL END;
    IF reason IS NOT NULL THEN
      UPDATE public.reader_preliminary_publications SET edition=NULL,status='withdrawn',withdrawn_at=clock_timestamp(),
        withdrawal_reason=reason WHERE id=p.id;
      DELETE FROM public.reader_preliminary_publication_sources WHERE tenant_id=p.tenant_id
        AND workspace_id=p.workspace_id AND publication_id=p.id;
      INSERT INTO public.public_api_audit_events(id,tenant_id,workspace_id,actor_type,actor_id,action,outcome,
        reason_code,resource_type,resource_id,metadata,occurred_at) VALUES
        (gen_random_uuid(),p.tenant_id,p.workspace_id,'system','preliminary-cleanup','preliminary_publications.erase',
        'allowed',reason,'preliminary_publication',p.id::text,jsonb_build_object('editionDigest',p.edition_digest),clock_timestamp());
      erased:=erased+1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('scanned',scanned,'erased',erased,'cursor',CASE WHEN scanned=100 THEN last_id ELSE NULL END);
END $fn$;

REVOKE ALL ON FUNCTION public.reader_preliminary_validate_edition(jsonb),public.reader_preliminary_context(uuid,uuid),
  public.reader_preliminary_lock_scope(uuid,uuid,uuid,uuid),public.reader_preliminary_lock_sources(jsonb),
  public.reader_preliminary_receipt(public.reader_preliminary_publications),public.reader_preliminary_write(jsonb),
  public.reader_preliminary_read(jsonb),public.reader_preliminary_cleanup(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reader_preliminary_write(jsonb),public.reader_preliminary_read(jsonb)
  TO social_monitor_reader_summary_publication_runtime;
GRANT EXECUTE ON FUNCTION public.reader_preliminary_cleanup(uuid) TO social_monitor_tenant_system_runtime;
RESET ROLE;
SET LOCAL ROLE social_monitor_public_schema_owner;
REVOKE CREATE ON SCHEMA public FROM social_monitor_reader_summary_publication_owner;
RESET ROLE;
COMMIT;
