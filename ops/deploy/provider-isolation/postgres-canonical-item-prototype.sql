-- Disposable-cluster experiment ONLY. This is not a migration or deployable
-- function. The real read models, retention and complete privilege audit are
-- not implemented. The function owner is the test cluster's superuser.
ALTER TABLE source_fence_test.authorities ADD COLUMN provider_key text NOT NULL DEFAULT 'synthetic-provider';

CREATE TABLE source_fence_test.item_observations (
  tenant_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  source_binding_id uuid NOT NULL,
  source_item_id uuid NOT NULL,
  provider_key text NOT NULL,
  provider_item_id text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id, source_binding_id, provider_key, provider_item_id),
  FOREIGN KEY (tenant_id, workspace_id, source_item_id, provider_key)
    REFERENCES public.source_items (tenant_id, workspace_id, id, provider_key)
);
ALTER TABLE source_fence_test.item_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_fence_test.item_observations FORCE ROW LEVEL SECURITY;
CREATE POLICY observations_scope ON source_fence_test.item_observations
  USING (source_fence_test.authorized(tenant_id, workspace_id, source_binding_id));
GRANT SELECT ON source_fence_test.item_observations TO source_fence_a, source_fence_b;

-- The test broker creates a canonical identity once, then records each
-- binding's own observation. It never changes a previously created canonical
-- row; it returns only an ID and does not disclose another binding's content.
-- Its security-definer owner is deliberately confined to the disposable test.
CREATE FUNCTION source_fence_test.record_observation(
  p_tenant uuid, p_workspace uuid, p_binding uuid, p_item_id uuid,
  p_provider text, p_external_id text, p_url text, p_title text, p_body text,
  p_observed_at timestamptz
) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE canonical_id uuid;
BEGIN
  IF NOT source_fence_test.authorized(p_tenant, p_workspace, p_binding) THEN
    RAISE EXCEPTION 'source authority denied' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM source_fence_test.authorities a
    WHERE a.role_oid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user)
      AND a.provider_key = p_provider AND a.active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'provider authority denied' USING ERRCODE = '42501';
  END IF;
  IF p_item_id IS NULL OR p_observed_at IS NULL OR p_external_id IS NULL OR p_external_id = ''
     OR p_title IS NULL OR p_body IS NULL OR p_url IS NULL THEN
    RAISE EXCEPTION 'invalid synthetic observation' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.source_items
    (id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
     canonical_url,title,body,published_at,content_hash,observed_at,metadata)
  VALUES (p_item_id,p_tenant,p_workspace,p_binding,p_provider,p_external_id,
          p_url,p_title,p_body,p_observed_at,'synthetic',p_observed_at,'{}')
  ON CONFLICT (tenant_id,workspace_id,provider_key,provider_item_id) DO NOTHING
  RETURNING id INTO canonical_id;
  IF canonical_id IS NULL THEN
    SELECT id INTO canonical_id FROM public.source_items
      WHERE tenant_id=p_tenant AND workspace_id=p_workspace
        AND provider_key=p_provider AND provider_item_id=p_external_id;
    IF canonical_id IS NULL THEN
      RAISE EXCEPTION 'canonical identity not visible' USING ERRCODE = '40001';
    END IF;
  END IF;
  INSERT INTO source_fence_test.item_observations
    (tenant_id,workspace_id,source_binding_id,source_item_id,provider_key,provider_item_id,title,body,observed_at)
  VALUES (p_tenant,p_workspace,p_binding,canonical_id,p_provider,p_external_id,p_title,p_body,p_observed_at)
  ON CONFLICT (tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id)
  DO UPDATE SET title=EXCLUDED.title, body=EXCLUDED.body, observed_at=EXCLUDED.observed_at
  WHERE source_fence_test.item_observations.source_item_id=EXCLUDED.source_item_id
    AND source_fence_test.item_observations.observed_at < EXCLUDED.observed_at;
  IF NOT EXISTS (SELECT 1 FROM source_fence_test.item_observations o
                 WHERE o.tenant_id=p_tenant AND o.workspace_id=p_workspace
                   AND o.source_binding_id=p_binding AND o.provider_key=p_provider
                   AND o.provider_item_id=p_external_id AND o.source_item_id=canonical_id) THEN
    RAISE EXCEPTION 'observation identity mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN canonical_id;
END;
$$;
REVOKE ALL ON FUNCTION source_fence_test.record_observation(uuid,uuid,uuid,uuid,text,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION source_fence_test.record_observation(uuid,uuid,uuid,uuid,text,text,text,text,text,timestamptz)
  TO source_fence_a, source_fence_b;

-- A source-owned inbox has no foreign key or uniqueness constraint on the
-- shared canonical identity. Each source can commit its own observation even
-- when another source's observation of the same item is still uncommitted.
-- A durable, independently fenced materializer is NOT implemented here.
CREATE TABLE source_fence_test.staged_observations (
  tenant_id uuid NOT NULL, workspace_id uuid NOT NULL, source_binding_id uuid NOT NULL,
  provider_key text NOT NULL, provider_item_id text NOT NULL,
  title text NOT NULL, body text NOT NULL, observed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id, source_binding_id, provider_key, provider_item_id)
);
ALTER TABLE source_fence_test.staged_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_fence_test.staged_observations FORCE ROW LEVEL SECURITY;
CREATE POLICY staged_scope ON source_fence_test.staged_observations
  USING (source_fence_test.authorized(tenant_id,workspace_id,source_binding_id));
GRANT SELECT ON source_fence_test.staged_observations TO source_fence_a, source_fence_b;

CREATE FUNCTION source_fence_test.stage_observation(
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
  DO UPDATE SET title=EXCLUDED.title,body=EXCLUDED.body,observed_at=EXCLUDED.observed_at
  WHERE source_fence_test.staged_observations.observed_at < EXCLUDED.observed_at;
END;
$$;
REVOKE ALL ON FUNCTION source_fence_test.stage_observation(uuid,uuid,uuid,text,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION source_fence_test.stage_observation(uuid,uuid,uuid,text,text,text,text,timestamptz)
  TO source_fence_a, source_fence_b;
