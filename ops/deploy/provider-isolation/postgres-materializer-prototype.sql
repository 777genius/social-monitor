-- Disposable PostgreSQL experiment ONLY. Not a migration, runtime worker,
-- production authorization policy, cursor protocol, or complete projection.
-- The security-definer owner in this experiment is the test-cluster superuser.
CREATE ROLE source_fence_materializer LOGIN NOINHERIT NOBYPASSRLS;
GRANT USAGE ON SCHEMA source_fence_test TO source_fence_materializer;

ALTER TABLE source_fence_test.staged_observations
  ADD COLUMN interest_id uuid NOT NULL DEFAULT '10000000-0000-4000-8000-000000000005',
  ADD COLUMN revision bigint NOT NULL DEFAULT 1,
  ADD COLUMN materialized_revision bigint NOT NULL DEFAULT 0,
  ADD COLUMN materialized_feed_id uuid;

-- This is an exact copy of the test-only ingestion function with a revision
-- increment. It does not retain a history of all scan observations.
CREATE OR REPLACE FUNCTION source_fence_test.stage_observation(
  p_tenant uuid, p_workspace uuid, p_binding uuid, p_provider text,
  p_external_id text, p_title text, p_body text, p_observed_at timestamptz
) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  IF NOT source_fence_test.authorized(p_tenant, p_workspace, p_binding) THEN
    RAISE EXCEPTION 'source authority denied' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM source_fence_test.authorities a
    WHERE a.role_oid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user)
      AND a.provider_key=p_provider AND a.active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'provider authority denied' USING ERRCODE='42501';
  END IF;
  IF p_external_id IS NULL OR p_external_id='' OR p_title IS NULL
     OR p_body IS NULL OR p_observed_at IS NULL THEN
    RAISE EXCEPTION 'invalid synthetic observation' USING ERRCODE='22023';
  END IF;
  INSERT INTO source_fence_test.staged_observations
    (tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,title,body,observed_at)
  VALUES (p_tenant,p_workspace,p_binding,p_provider,p_external_id,p_title,p_body,p_observed_at)
  ON CONFLICT (tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id)
  DO UPDATE SET title=EXCLUDED.title,body=EXCLUDED.body,observed_at=EXCLUDED.observed_at,
    revision=source_fence_test.staged_observations.revision+1
  WHERE source_fence_test.staged_observations.observed_at < EXCLUDED.observed_at;
END;
$$;

CREATE FUNCTION source_fence_test.materialize_one(
  p_tenant uuid, p_workspace uuid, p_binding uuid, p_provider text, p_external_id text
) RETURNS TABLE(outcome text, feed_id uuid) LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE
  item source_fence_test.staged_observations%ROWTYPE;
  source_id uuid;
  projected_id uuid;
  projected_source_id uuid;
  projected_workspace_id uuid;
  dedupe text;
  changed_rows integer;
  previous_lock_timeout text := current_setting('lock_timeout');
BEGIN
  -- Lock timeout is local to this caller transaction. A timed-out conflict is
  -- rolled back inside the exception block and does not mark the row complete.
  PERFORM set_config('lock_timeout', '150ms', true);
  BEGIN
    SELECT * INTO item FROM source_fence_test.staged_observations s
      WHERE s.tenant_id=p_tenant AND s.workspace_id=p_workspace AND s.source_binding_id=p_binding
        AND s.provider_key=p_provider AND s.provider_item_id=p_external_id
      FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      PERFORM set_config('lock_timeout', previous_lock_timeout, true);
      RETURN QUERY SELECT 'unavailable'::text, NULL::uuid;
      RETURN;
    END IF;
    IF item.materialized_revision=item.revision THEN
      IF item.materialized_feed_id IS NULL THEN
        RAISE EXCEPTION 'missing materialized feed identity' USING ERRCODE='23514';
      END IF;
      PERFORM set_config('lock_timeout', previous_lock_timeout, true);
      RETURN QUERY SELECT 'projected_in_transaction'::text, item.materialized_feed_id;
      RETURN;
    END IF;
    -- Updating an existing published item's content and provenance needs a
    -- separate contract; do not falsely claim a later revision was projected.
    IF item.materialized_revision<>0 THEN
      PERFORM set_config('lock_timeout', previous_lock_timeout, true);
      RETURN QUERY SELECT 'unsupported_revision'::text, item.materialized_feed_id;
      RETURN;
    END IF;
    INSERT INTO public.source_items
      (id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
       canonical_url,title,body,published_at,content_hash,observed_at,metadata)
    VALUES (gen_random_uuid(),item.tenant_id,item.workspace_id,item.source_binding_id,
            item.provider_key,item.provider_item_id,'https://example.test/materialized',
            item.title,item.body,item.observed_at,'synthetic',item.observed_at,'{}')
    ON CONFLICT (tenant_id,workspace_id,provider_key,provider_item_id) DO NOTHING
    RETURNING id INTO source_id;
    IF source_id IS NULL THEN
      SELECT id INTO source_id FROM public.source_items s
        WHERE s.tenant_id=item.tenant_id AND s.workspace_id=item.workspace_id
          AND s.provider_key=item.provider_key AND s.provider_item_id=item.provider_item_id;
      IF source_id IS NULL THEN
        RAISE EXCEPTION 'canonical identity not visible' USING ERRCODE='40001';
      END IF;
    END IF;
    dedupe := item.provider_key || ':' || item.provider_item_id;
    INSERT INTO public.feed_items
      (id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,
       dedupe_key,canonical_url,title,body_preview,published_at,observed_at,updated_at)
    VALUES (gen_random_uuid(),item.tenant_id,item.workspace_id,item.interest_id,source_id,
            item.source_binding_id,item.provider_key,dedupe,'https://example.test/materialized',
            item.title,item.body,item.observed_at,item.observed_at,item.observed_at)
    ON CONFLICT (tenant_id,interest_id,dedupe_key) DO NOTHING
    RETURNING id INTO projected_id;
    IF projected_id IS NULL THEN
      SELECT id,source_item_id,workspace_id INTO projected_id,projected_source_id,projected_workspace_id FROM public.feed_items f
        WHERE f.tenant_id=item.tenant_id AND f.interest_id=item.interest_id AND f.dedupe_key=dedupe;
      IF projected_id IS NULL OR projected_source_id<>source_id OR projected_workspace_id<>item.workspace_id THEN
        RAISE EXCEPTION 'feed identity mismatch' USING ERRCODE='23514';
      END IF;
    END IF;
    UPDATE source_fence_test.staged_observations s
      SET materialized_revision=item.revision,materialized_feed_id=projected_id
      WHERE s.tenant_id=item.tenant_id AND s.workspace_id=item.workspace_id
        AND s.source_binding_id=item.source_binding_id AND s.provider_key=item.provider_key
        AND s.provider_item_id=item.provider_item_id;
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    IF changed_rows<>1 THEN
      RAISE EXCEPTION 'staged identity changed' USING ERRCODE='23514';
    END IF;
    PERFORM set_config('lock_timeout', previous_lock_timeout, true);
    RETURN QUERY SELECT 'projected_in_transaction'::text, projected_id;
  EXCEPTION WHEN lock_not_available THEN
    PERFORM set_config('lock_timeout', previous_lock_timeout, true);
    RETURN QUERY SELECT 'deferred'::text, NULL::uuid;
  END;
END;
$$;
REVOKE ALL ON FUNCTION source_fence_test.materialize_one(uuid,uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION source_fence_test.materialize_one(uuid,uuid,uuid,text,text)
  TO source_fence_materializer;
