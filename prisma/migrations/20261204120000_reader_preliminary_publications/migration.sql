-- @social-monitor-forward-migration
-- Separate editorial storage; no generated artifact, model assessment, job or outbox.
BEGIN;
SET LOCAL ROLE "social_monitor_public_schema_owner";
GRANT USAGE, CREATE ON SCHEMA public TO social_monitor_reader_summary_publication_owner;
GRANT SELECT ON public.tenants, public.workspaces, public.users, public.memberships,
  public.interests, public.source_bindings, public.source_catalog_entries,
  public.source_items, public.feed_items TO social_monitor_reader_summary_publication_owner;
-- Row locks require UPDATE. Only the protected owner gains this capability.
GRANT UPDATE(id) ON public.tenants, public.workspaces, public.users, public.memberships,
  public.interests, public.source_bindings, public.source_catalog_entries,
  public.source_items, public.feed_items TO social_monitor_reader_summary_publication_owner;
GRANT INSERT ON public.public_api_audit_events TO social_monitor_reader_summary_publication_owner;
RESET ROLE;
SET LOCAL ROLE "social_monitor_reader_summary_publication_owner";

CREATE TABLE "reader_preliminary_publications" (
  id uuid PRIMARY KEY,
  "tenant_id" uuid NOT NULL,
  "workspace_id" uuid NOT NULL,
  interest_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  local_day date NOT NULL,
  timezone text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 128),
  period_started_at timestamptz(6) NOT NULL,
  period_ended_at timestamptz(6) NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  edition_digest char(64) NOT NULL CHECK (edition_digest ~ '^[0-9a-f]{64}$'),
  edition jsonb,
  accepted_at timestamptz(6) NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','withdrawn')),
  withdrawn_at timestamptz(6),
  withdrawal_reason text CHECK (withdrawal_reason IN ('owner_withdrawn','source_changed')),
  audit_id uuid NOT NULL UNIQUE,
  CONSTRAINT reader_preliminary_publications_scope_key UNIQUE (tenant_id,workspace_id,id),
  CONSTRAINT reader_preliminary_publications_idempotency_key UNIQUE
    (tenant_id,workspace_id,interest_id,actor_id,idempotency_key),
  CONSTRAINT reader_preliminary_publications_payload_check CHECK (
    period_ended_at>period_started_at AND
    ((status='active' AND edition IS NOT NULL AND withdrawn_at IS NULL AND withdrawal_reason IS NULL)
      OR (status='withdrawn' AND edition IS NULL AND withdrawn_at IS NOT NULL AND withdrawal_reason IS NOT NULL))),
  CONSTRAINT reader_preliminary_publications_size_check CHECK (octet_length(edition::text)<=1048576)
);
-- UTC windows make timezone aliases collide. Withdrawal preserves the receipt.
CREATE UNIQUE INDEX reader_preliminary_publications_active_window ON public.reader_preliminary_publications
  (tenant_id,workspace_id,interest_id,period_started_at,period_ended_at) WHERE status='active';
CREATE INDEX reader_preliminary_publications_day ON public.reader_preliminary_publications
  (tenant_id,workspace_id,interest_id,local_day,timezone) WHERE status='active';
CREATE INDEX reader_preliminary_publications_cleanup ON public.reader_preliminary_publications(id) WHERE status='active';

CREATE TABLE "reader_preliminary_publication_sources" (
  "tenant_id" uuid NOT NULL, "workspace_id" uuid NOT NULL, publication_id uuid NOT NULL,
  feed_item_id uuid NOT NULL, source_item_id uuid NOT NULL, source_binding_id uuid NOT NULL,
  source_revision_sha256 char(64) NOT NULL CHECK (source_revision_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id,workspace_id,publication_id,feed_item_id),
  CONSTRAINT reader_preliminary_sources_publication_fkey FOREIGN KEY (tenant_id,workspace_id,publication_id)
    REFERENCES public.reader_preliminary_publications(tenant_id,workspace_id,id) ON DELETE CASCADE
);
-- Source removal stays possible. Reads fail closed; cleanup clears missing-source payloads.
CREATE INDEX reader_preliminary_sources_source ON public.reader_preliminary_publication_sources
  (tenant_id,workspace_id,source_item_id);
ALTER TABLE "reader_preliminary_publications" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reader_preliminary_publications" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "reader_preliminary_publications"
  USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))
  WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id));
ALTER TABLE "reader_preliminary_publication_sources" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reader_preliminary_publication_sources" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "reader_preliminary_publication_sources"
  USING (public.social_monitor_rls_workspace_match(tenant_id,workspace_id))
  WITH CHECK (public.social_monitor_rls_workspace_match(tenant_id,workspace_id));
REVOKE ALL ON public.reader_preliminary_publications, public.reader_preliminary_publication_sources
  FROM PUBLIC, social_monitor_reader_summary_publication_runtime, social_monitor_tenant_system_runtime;

-- This single SQL definition serves preview, admission and reads. Explicit UTC
-- timestamps avoid TS/SQL serialization differences. Routine observation times
-- are omitted; content, query, binding config and projection identity are bound.
CREATE FUNCTION public.reader_preliminary_sources(t uuid,w uuid,i uuid,ids uuid[])
RETURNS TABLE(tenant_id text,workspace_id text,interest_id text,feed_id text,source_id text,
  binding_id text,source_tenant_id text,source_workspace_id text,source_binding_id text,
  content_hash text,canonical_url text,published_at text)
LANGUAGE sql STABLE PARALLEL SAFE SET search_path=pg_catalog AS $fn$
  SELECT f.tenant_id::text,f.workspace_id::text,f.interest_id::text,f.id::text,s.id::text,
    f.source_binding_id::text,s.tenant_id::text,s.workspace_id::text,s.source_binding_id::text,
    encode(sha256(convert_to(jsonb_build_array('preliminary-source-v1',
      s.id,s.source_binding_id,s.provider_key,s.content_hash,s.title,s.body,s.canonical_url,s.author_handle,
      to_char(s.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      f.id,f.source_item_id,f.source_binding_id,f.provider_key,f.canonical_url,f.title,f.body_preview,
      to_char(f.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      interest.id,interest.name,interest.query,
      b.id,b.interest_id,b.source_catalog_entry_id,b.capability_profile_version,b.config,
      c.provider_key
    )::text,'UTF8')),'hex'),f.canonical_url,
    to_char(f.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  FROM public.feed_items f JOIN public.source_items s ON s.tenant_id=f.tenant_id
    AND s.workspace_id=f.workspace_id AND s.id=f.source_item_id AND s.provider_key=f.provider_key
    AND s.source_binding_id=f.source_binding_id
  JOIN public.interests interest ON interest.tenant_id=f.tenant_id AND interest.workspace_id=f.workspace_id
    AND interest.id=f.interest_id AND interest.status='ENABLED' AND interest.deleted_at IS NULL
  JOIN public.source_bindings b ON b.tenant_id=f.tenant_id AND b.workspace_id=f.workspace_id
    AND b.id=f.source_binding_id AND b.interest_id=f.interest_id AND b.status='ENABLED' AND b.deleted_at IS NULL
  JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id AND c.provider_key=f.provider_key
  JOIN public.workspaces workspace ON workspace.id=f.workspace_id AND workspace.tenant_id=f.tenant_id
    AND workspace.deleted_at IS NULL
  JOIN public.tenants tenant ON tenant.id=workspace.tenant_id AND tenant.deleted_at IS NULL
  WHERE f.tenant_id=t AND f.workspace_id=w AND f.interest_id=i AND f.id=ANY(ids)
    AND cardinality(ids) BETWEEN 1 AND 2000 AND f.status='VISIBLE'
    AND f.published_at<=clock_timestamp() AND s.created_at+interval '180 days'>clock_timestamp()
    AND COALESCE(s.metadata->>'deleted','false')<>'true'
    AND COALESCE(s.metadata->>'dead','false')<>'true'
    AND COALESCE(s.metadata->>'banned','false')<>'true'
    AND NOT EXISTS (SELECT 1 FROM public.feed_items revoked WHERE revoked.tenant_id=f.tenant_id
      AND revoked.workspace_id=f.workspace_id AND revoked.interest_id=f.interest_id
      AND revoked.source_item_id=f.source_item_id AND revoked.status='TOMBSTONED')
$fn$;
REVOKE ALL ON FUNCTION public.reader_preliminary_sources(uuid,uuid,uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reader_preliminary_sources(uuid,uuid,uuid,uuid[])
  TO social_monitor_reader_summary_publication_runtime;

CREATE FUNCTION public.reader_preliminary_authorized(t uuid,w uuid,i uuid,actor uuid,writing boolean)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
  SELECT EXISTS (SELECT 1 FROM public.memberships m
    JOIN public.users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.deleted_at IS NULL
    JOIN public.workspaces workspace ON workspace.id=m.workspace_id AND workspace.tenant_id=m.tenant_id
      AND workspace.deleted_at IS NULL
    JOIN public.tenants tenant ON tenant.id=m.tenant_id AND tenant.deleted_at IS NULL
    JOIN public.interests interest ON interest.id=i AND interest.tenant_id=m.tenant_id AND interest.workspace_id=m.workspace_id
    WHERE m.tenant_id=t AND m.workspace_id=w AND m.user_id=actor
      AND (NOT writing OR m.role IN ('OWNER','ADMIN')))
$fn$;
REVOKE ALL ON FUNCTION public.reader_preliminary_authorized(uuid,uuid,uuid,uuid,boolean) FROM PUBLIC;

CREATE FUNCTION public.reader_preliminary_sources_match(edition jsonb) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
  WITH citations AS (SELECT DISTINCT citation FROM jsonb_array_elements(edition->'claims') claim,
    LATERAL jsonb_array_elements(claim->'citations') citation),
  live AS (SELECT * FROM public.reader_preliminary_sources((edition->>'tenantId')::uuid,
    (edition->>'workspaceId')::uuid,(edition->>'interestId')::uuid,
    ARRAY(SELECT (citation->>'feedItemId')::uuid FROM citations)))
  SELECT EXISTS (SELECT 1 FROM citations) AND NOT EXISTS (
    SELECT 1 FROM citations c WHERE NOT EXISTS (SELECT 1 FROM live s
      WHERE s.feed_id=c.citation->>'feedItemId' AND s.source_id=c.citation->>'sourceItemId'
        AND s.binding_id=c.citation->>'sourceBindingId' AND s.content_hash=c.citation->>'sourceRevisionSha256'
        AND s.canonical_url=c.citation->>'url'))
$fn$;
REVOKE ALL ON FUNCTION public.reader_preliminary_sources_match(jsonb) FROM PUBLIC;

RESET ROLE;
SET LOCAL ROLE "social_monitor_public_schema_owner";
REVOKE CREATE ON SCHEMA public FROM social_monitor_reader_summary_publication_owner;
RESET ROLE;
COMMIT;
