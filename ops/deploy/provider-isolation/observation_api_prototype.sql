-- Disposable experiment only: SECURITY DEFINER executes as the existing
-- synthetic NOLOGIN owner under FORCE RLS. Never install as a migration.
CREATE FUNCTION public.test_observation_admission(t uuid,w uuid,b uuid,j uuid,p text,a uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT public.source_scan_scope_matches(t,w,b,p) THEN
    RAISE EXCEPTION 'source scope unavailable' USING ERRCODE='42501';
  END IF;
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
