-- Isolated synthetic database only; never install on an existing database.
DO $$ BEGIN
  IF current_database() !~ '^test_reddit_receipt_[a-f0-9]{32}$' THEN
    RAISE EXCEPTION 'synthetic receipt database required';
  END IF;
END $$;
CREATE ROLE social_monitor_public_schema_owner NOLOGIN NOBYPASSRLS;
CREATE ROLE social_monitor_collection_v2 NOLOGIN NOINHERIT NOBYPASSRLS VALID UNTIL '2000-01-01';
CREATE TABLE public.source_catalog_entries (id uuid PRIMARY KEY,provider_key text NOT NULL);
CREATE TABLE public.source_bindings (id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,
  interest_id uuid NOT NULL,source_catalog_entry_id uuid NOT NULL,status text NOT NULL,deleted_at timestamptz);
INSERT INTO public.source_catalog_entries VALUES ('00000000-0000-7000-8000-000000006100','reddit');
INSERT INTO public.source_bindings VALUES ('00000000-0000-7000-8000-000000006113',
  '00000000-0000-7000-8000-000000006101','00000000-0000-7000-8000-000000006102',
  '00000000-0000-7000-8000-000000006105','00000000-0000-7000-8000-000000006100','ENABLED',NULL);
CREATE TABLE public.source_items (id uuid PRIMARY KEY);
CREATE TABLE public.feed_items (id uuid PRIMARY KEY);
ALTER TABLE public.source_items OWNER TO social_monitor_public_schema_owner;
ALTER TABLE public.feed_items OWNER TO social_monitor_public_schema_owner;
ALTER TABLE public.source_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.source_items FORCE ROW LEVEL SECURITY;
ALTER TABLE public.feed_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feed_items FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE ON public.source_items,public.feed_items TO social_monitor_collection_v2;
CREATE FUNCTION public.social_monitor_current_source_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog' AS $function$
BEGIN
  IF TG_NARGS <> 1 OR TG_ARGV[0] !~ '^[1-9][0-9]{0,9}$'
     OR SESSION_USER <> 'social_monitor_collection_v2'
     OR SESSION_USER::pg_catalog.regrole::pg_catalog.oid <> TG_ARGV[0]::pg_catalog.oid
  THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'current source writer excluded';
  END IF;
  IF TG_LEVEL = 'STATEMENT' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public.social_monitor_current_source_guard() OWNER TO social_monitor_public_schema_owner;
DO $$ DECLARE role_oid oid; table_name text; BEGIN
  SELECT oid INTO STRICT role_oid FROM pg_roles WHERE rolname='social_monitor_collection_v2';
  FOREACH table_name IN ARRAY ARRAY['source_items','feed_items'] LOOP
    EXECUTE format('CREATE TRIGGER social_monitor_current_source_rows BEFORE INSERT OR DELETE OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.social_monitor_current_source_guard(%L)',table_name,role_oid::text);
    EXECUTE format('CREATE TRIGGER social_monitor_current_source_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.social_monitor_current_source_guard(%L)',table_name,role_oid::text);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER social_monitor_current_source_rows',table_name);
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER social_monitor_current_source_truncate',table_name);
  END LOOP;
END $$;
