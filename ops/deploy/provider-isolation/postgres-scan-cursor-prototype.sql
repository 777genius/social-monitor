-- TEST-ONLY disposable-cluster protocol; never install in production. It uses
-- a superuser-owned security-definer and synthetic projection semantics.
-- Keep this older CAS experiment in its own table. The real Prisma checkpoint
-- has a generation-scoped unique key, not this prototype's legacy key.
CREATE TABLE source_fence_test.scan_cursor_checkpoints (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_id uuid NOT NULL,
  source_binding_id uuid NOT NULL, provider_key text NOT NULL,
  cursor_payload jsonb NOT NULL, updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id,source_binding_id,provider_key)
);
CREATE TABLE source_fence_test.scan_batches (
  attempt_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_id uuid NOT NULL,
  binding_id uuid NOT NULL, provider_key text NOT NULL,
  expected_count integer NOT NULL CHECK (expected_count BETWEEN 1 AND 1000),
  base_cursor jsonb, next_cursor jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('OPEN','SEALED','APPLIED'))
);
CREATE UNIQUE INDEX source_fence_one_open_batch
  ON source_fence_test.scan_batches (tenant_id,workspace_id,binding_id)
  WHERE state IN ('OPEN','SEALED');
CREATE TABLE source_fence_test.scan_batch_items (
  attempt_id uuid NOT NULL REFERENCES source_fence_test.scan_batches(attempt_id),
  ordinal integer NOT NULL CHECK (ordinal >= 0), external_id text NOT NULL,
  title text NOT NULL, body text NOT NULL, observed_at timestamptz NOT NULL,
  feed_id uuid, PRIMARY KEY (attempt_id,ordinal), UNIQUE (attempt_id,external_id)
);

CREATE FUNCTION source_fence_test.capture_begin(
  p_attempt uuid,p_tenant uuid,p_workspace uuid,p_binding uuid,p_provider text,
  p_expected integer,p_base jsonb,p_next jsonb
) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT source_fence_test.authorized(p_tenant,p_workspace,p_binding) THEN
    RAISE EXCEPTION 'source authority denied' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM source_fence_test.authorities a
    WHERE a.role_oid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user)
      AND a.provider_key=p_provider AND a.active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'provider authority denied' USING ERRCODE='42501'; END IF;
  -- This prototype has no independently verified empty-scan proof. Refuse
  -- empty batches rather than treating a failed fetch as a successful scan.
  IF p_attempt IS NULL OR p_expected IS NULL OR p_expected NOT BETWEEN 1 AND 1000 OR p_next IS NULL THEN
    RAISE EXCEPTION 'invalid scan batch' USING ERRCODE='22023';
  END IF;
  INSERT INTO source_fence_test.scan_batches
    VALUES (p_attempt,p_tenant,p_workspace,p_binding,p_provider,p_expected,p_base,p_next,'OPEN');
END;
$$;

CREATE FUNCTION source_fence_test.capture_item(
  p_attempt uuid,p_ordinal integer,p_external text,p_title text,p_body text,p_observed timestamptz
) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE batch source_fence_test.scan_batches%ROWTYPE;
BEGIN
  SELECT * INTO batch FROM source_fence_test.scan_batches WHERE attempt_id=p_attempt FOR UPDATE;
  IF NOT FOUND OR NOT source_fence_test.authorized(batch.tenant_id,batch.workspace_id,batch.binding_id) THEN
    RAISE EXCEPTION 'source authority denied' USING ERRCODE='42501';
  END IF;
  IF batch.state <> 'OPEN' OR p_ordinal IS NULL OR p_ordinal < 0 OR p_ordinal >= batch.expected_count
     OR p_external IS NULL OR p_external='' OR p_title IS NULL OR p_body IS NULL OR p_observed IS NULL THEN
    RAISE EXCEPTION 'invalid batch item' USING ERRCODE='22023';
  END IF;
  INSERT INTO source_fence_test.scan_batch_items(attempt_id,ordinal,external_id,title,body,observed_at)
    VALUES(p_attempt,p_ordinal,p_external,p_title,p_body,p_observed)
  ON CONFLICT (attempt_id,ordinal) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM source_fence_test.scan_batch_items i
    WHERE i.attempt_id=p_attempt AND i.ordinal=p_ordinal AND i.external_id=p_external
      AND i.title=p_title AND i.body=p_body AND i.observed_at=p_observed) THEN
    RAISE EXCEPTION 'batch item replay mismatch' USING ERRCODE='23514';
  END IF;
END;
$$;

CREATE FUNCTION source_fence_test.capture_seal(p_attempt uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE batch source_fence_test.scan_batches%ROWTYPE;
BEGIN
  SELECT * INTO batch FROM source_fence_test.scan_batches WHERE attempt_id=p_attempt FOR UPDATE;
  IF NOT FOUND OR NOT source_fence_test.authorized(batch.tenant_id,batch.workspace_id,batch.binding_id) THEN
    RAISE EXCEPTION 'source authority denied' USING ERRCODE='42501';
  END IF;
  IF batch.state <> 'OPEN' OR (SELECT count(*) FROM source_fence_test.scan_batch_items WHERE attempt_id=p_attempt) <> batch.expected_count THEN
    RAISE EXCEPTION 'scan batch incomplete' USING ERRCODE='23514';
  END IF;
  UPDATE source_fence_test.scan_batches SET state='SEALED' WHERE attempt_id=p_attempt;
END;
$$;

-- The materializer operates on exactly one immutable batch item. The status
-- describes only the current transaction; its effects are durable on commit.
CREATE FUNCTION source_fence_test.project_batch_item(p_attempt uuid,p_ordinal integer)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE batch source_fence_test.scan_batches%ROWTYPE; item source_fence_test.scan_batch_items%ROWTYPE;
        source_id uuid; projected_id uuid; projected_source uuid; actual_workspace uuid;
        actual_title text; actual_body text; canonical_observed timestamptz;
        feed_observed timestamptz; dedupe text;
        previous_lock_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout','150ms',true);
  BEGIN
    SELECT * INTO batch FROM source_fence_test.scan_batches WHERE attempt_id=p_attempt;
    IF NOT FOUND OR batch.state <> 'SEALED' THEN
      RAISE EXCEPTION 'batch is not sealed' USING ERRCODE='23514';
    END IF;
    SELECT * INTO item FROM source_fence_test.scan_batch_items
      WHERE attempt_id=p_attempt AND ordinal=p_ordinal FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      PERFORM set_config('lock_timeout',previous_lock_timeout,true);
      RETURN 'unavailable';
    END IF;
    IF item.feed_id IS NOT NULL THEN
      PERFORM set_config('lock_timeout',previous_lock_timeout,true);
      RETURN 'projected_in_transaction';
    END IF;
    INSERT INTO public.source_items
      (id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
       canonical_url,title,body,published_at,content_hash,observed_at,metadata)
    VALUES(gen_random_uuid(),batch.tenant_id,batch.workspace_id,batch.binding_id,batch.provider_key,
           item.external_id,'https://example.test/batch',item.title,item.body,item.observed_at,
           'synthetic',item.observed_at,'{}')
    ON CONFLICT (tenant_id,workspace_id,provider_key,provider_item_id) DO NOTHING RETURNING id INTO source_id;
    -- A source observation is immutable in the batch. The shared synthetic
    -- canonical row and feed converge on the latest observed version instead
    -- of letting an older binding overwrite it. Equal-time disagreement has
    -- no safe ordering and remains pending.
    SELECT id,title,body,observed_at INTO source_id,actual_title,actual_body,canonical_observed
      FROM public.source_items s WHERE s.tenant_id=batch.tenant_id AND s.workspace_id=batch.workspace_id
        AND s.provider_key=batch.provider_key AND s.provider_item_id=item.external_id FOR UPDATE;
    IF source_id IS NULL THEN RAISE EXCEPTION 'canonical not visible' USING ERRCODE='40001'; END IF;
    IF canonical_observed=item.observed_at AND (actual_title<>item.title OR actual_body<>item.body) THEN
      PERFORM set_config('lock_timeout',previous_lock_timeout,true);
      RETURN 'unsupported_content_revision';
    END IF;
    IF canonical_observed<item.observed_at THEN
      UPDATE public.source_items SET title=item.title,body=item.body,observed_at=item.observed_at
        WHERE id=source_id;
      actual_title:=item.title; actual_body:=item.body; canonical_observed:=item.observed_at;
    END IF;
    dedupe := batch.provider_key || ':' || item.external_id;
    INSERT INTO public.feed_items
      (id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,
       dedupe_key,canonical_url,title,body_preview,published_at,observed_at,updated_at)
    VALUES(gen_random_uuid(),batch.tenant_id,batch.workspace_id,'10000000-0000-4000-8000-000000000005',
           source_id,batch.binding_id,batch.provider_key,dedupe,'https://example.test/batch',
           actual_title,actual_body,item.observed_at,canonical_observed,canonical_observed)
    ON CONFLICT (tenant_id,interest_id,dedupe_key) DO NOTHING RETURNING id INTO projected_id;
    SELECT id,source_item_id,workspace_id,title,body_preview,observed_at
      INTO projected_id,projected_source,actual_workspace,actual_title,actual_body,feed_observed
      FROM public.feed_items f WHERE f.tenant_id=batch.tenant_id
        AND f.interest_id='10000000-0000-4000-8000-000000000005' AND f.dedupe_key=dedupe FOR UPDATE;
    IF projected_id IS NULL OR projected_source<>source_id OR actual_workspace<>batch.workspace_id
       OR feed_observed>canonical_observed THEN
      RAISE EXCEPTION 'feed identity or revision mismatch' USING ERRCODE='23514';
    END IF;
    IF feed_observed<canonical_observed THEN
      UPDATE public.feed_items f SET title=s.title,body_preview=s.body,observed_at=s.observed_at,
        updated_at=clock_timestamp() FROM public.source_items s WHERE f.id=projected_id AND s.id=source_id;
    ELSIF EXISTS (SELECT 1 FROM public.source_items s WHERE s.id=source_id
      AND (s.title,s.body) IS DISTINCT FROM (actual_title,actual_body)) THEN
      RAISE EXCEPTION 'feed equal-time content mismatch' USING ERRCODE='23514';
    END IF;
    UPDATE source_fence_test.scan_batch_items SET feed_id=projected_id
      WHERE attempt_id=p_attempt AND ordinal=p_ordinal;
    PERFORM set_config('lock_timeout',previous_lock_timeout,true);
    RETURN 'projected_in_transaction';
  EXCEPTION WHEN lock_not_available THEN
    PERFORM set_config('lock_timeout',previous_lock_timeout,true);
    RETURN 'deferred';
  END;
END;
$$;

CREATE FUNCTION source_fence_test.finish_batch(p_attempt uuid)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE batch source_fence_test.scan_batches%ROWTYPE; existing source_fence_test.scan_cursor_checkpoints%ROWTYPE;
        created uuid;
BEGIN
  SELECT * INTO batch FROM source_fence_test.scan_batches WHERE attempt_id=p_attempt FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'batch missing' USING ERRCODE='23514'; END IF;
  IF batch.state='APPLIED' THEN RETURN 'applied_in_transaction'; END IF;
  IF batch.state<>'SEALED' THEN RETURN 'not_sealed'; END IF;
  IF (SELECT count(*) FROM source_fence_test.scan_batch_items
      WHERE attempt_id=p_attempt AND feed_id IS NOT NULL)<>batch.expected_count THEN
    RETURN 'pending';
  END IF;
  SELECT * INTO existing FROM source_fence_test.scan_cursor_checkpoints c
    WHERE c.tenant_id=batch.tenant_id AND c.source_binding_id=batch.binding_id
      AND c.provider_key=batch.provider_key FOR UPDATE;
  IF FOUND THEN
    IF existing.workspace_id<>batch.workspace_id OR existing.cursor_payload IS DISTINCT FROM batch.base_cursor THEN
      RETURN 'stale_cursor';
    END IF;
    UPDATE source_fence_test.scan_cursor_checkpoints SET cursor_payload=batch.next_cursor,updated_at=clock_timestamp()
      WHERE id=existing.id;
  ELSE
    IF batch.base_cursor IS NOT NULL THEN RETURN 'stale_cursor'; END IF;
    INSERT INTO source_fence_test.scan_cursor_checkpoints
      (id,tenant_id,workspace_id,source_binding_id,provider_key,cursor_payload,updated_at)
    VALUES(gen_random_uuid(),batch.tenant_id,batch.workspace_id,batch.binding_id,batch.provider_key,batch.next_cursor,clock_timestamp())
    ON CONFLICT (tenant_id,source_binding_id,provider_key) DO NOTHING RETURNING id INTO created;
    IF created IS NULL THEN RETURN 'stale_cursor'; END IF;
  END IF;
  UPDATE source_fence_test.scan_batches SET state='APPLIED' WHERE attempt_id=p_attempt;
  RETURN 'applied_in_transaction';
END;
$$;

REVOKE ALL ON FUNCTION source_fence_test.capture_begin(uuid,uuid,uuid,uuid,text,integer,jsonb,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION source_fence_test.capture_item(uuid,integer,text,text,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION source_fence_test.capture_seal(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION source_fence_test.project_batch_item(uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION source_fence_test.finish_batch(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION source_fence_test.capture_begin(uuid,uuid,uuid,uuid,text,integer,jsonb,jsonb),
  source_fence_test.capture_item(uuid,integer,text,text,text,timestamptz),source_fence_test.capture_seal(uuid)
  TO source_fence_a,source_fence_b;
GRANT EXECUTE ON FUNCTION source_fence_test.project_batch_item(uuid,integer),source_fence_test.finish_batch(uuid)
  TO source_fence_materializer;
