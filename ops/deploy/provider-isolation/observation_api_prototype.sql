-- Disposable experiment only: SECURITY DEFINER executes as the existing
-- synthetic NOLOGIN owner under FORCE RLS. Never install as a migration.
CREATE TABLE public.test_observation_attempts (
  role_oid oid PRIMARY KEY, role_name text NOT NULL UNIQUE, admission_id uuid NOT NULL UNIQUE,
  tenant_id uuid NOT NULL, workspace_id uuid NOT NULL, binding_id uuid NOT NULL,
  job_id uuid NOT NULL, provider_key text NOT NULL
);
ALTER TABLE public.test_observation_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.test_observation_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_only ON public.test_observation_attempts TO social_monitor_public_schema_owner
  USING (true) WITH CHECK (true);
REVOKE ALL ON public.test_observation_attempts FROM PUBLIC;
CREATE FUNCTION public.test_observation_attempt_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'observation attempt identity is immutable' USING ERRCODE='23514';
END $$;
REVOKE ALL ON FUNCTION public.test_observation_attempt_immutable() FROM PUBLIC;
CREATE TRIGGER test_observation_attempt_immutable BEFORE UPDATE OR DELETE ON public.test_observation_attempts
  FOR EACH ROW EXECUTE FUNCTION public.test_observation_attempt_immutable();
CREATE TRIGGER test_observation_attempt_no_truncate BEFORE TRUNCATE ON public.test_observation_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION public.test_observation_attempt_immutable();

CREATE FUNCTION public.test_observation_admission(t uuid,w uuid,b uuid,j uuid,p text,a uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT public.source_scan_scope_matches(t,w,b,p) THEN
    RAISE EXCEPTION 'source scope unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.test_observation_attempts m JOIN pg_catalog.pg_roles r
    ON r.oid=m.role_oid AND r.rolname=m.role_name
    WHERE r.rolname=session_user AND m.tenant_id=t AND m.workspace_id=w
      AND m.binding_id=b AND m.job_id=j AND m.provider_key=p AND m.admission_id=a FOR SHARE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'attempt unavailable' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.source_scan_admissions x WHERE x.id=a AND x.tenant_id=t
    AND x.workspace_id=w AND x.source_binding_id=b AND x.scan_job_id=j AND x.provider_key=p FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'admission unavailable' USING ERRCODE='42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.test_observation_admission(uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC;

CREATE FUNCTION public.test_observation_batch(t uuid,w uuid,b uuid,j uuid,p text,a uuid,id uuid,at timestamptz,n int,d text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.test_observation_admission(t,w,b,j,p,a);
  INSERT INTO public.source_observation_batches(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,observed_at,item_count,payload_digest)
    VALUES (id,t,w,b,j,p,at,n,d);
END $$;
REVOKE ALL ON FUNCTION public.test_observation_batch(uuid,uuid,uuid,uuid,text,uuid,uuid,timestamptz,int,text) FROM PUBLIC;

CREATE FUNCTION public.test_observation_item(t uuid,w uuid,b uuid,j uuid,p text,a uuid,id uuid,external text,at timestamptz,payload jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.test_observation_admission(t,w,b,j,p,a);
  INSERT INTO public.source_observation_inbox(id,tenant_id,workspace_id,source_binding_id,scan_job_id,provider_key,external_id,observed_at,payload)
    VALUES (id,t,w,b,j,p,external,at,payload);
END $$;
REVOKE ALL ON FUNCTION public.test_observation_item(uuid,uuid,uuid,uuid,text,uuid,uuid,text,timestamptz,jsonb) FROM PUBLIC;

CREATE FUNCTION public.test_observation_seal(t uuid,w uuid,b uuid,j uuid,p text,a uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.test_observation_admission(t,w,b,j,p,a);
  UPDATE public.source_observation_batches x SET sealed=true WHERE x.tenant_id=t AND x.workspace_id=w
    AND x.source_binding_id=b AND x.scan_job_id=j AND x.provider_key=p;
  IF NOT FOUND THEN RAISE EXCEPTION 'open batch unavailable' USING ERRCODE='23514'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.test_observation_seal(uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC;
