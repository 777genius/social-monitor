import type { Client } from 'pg';

export type CaptureRoleRequest = {
  readonly roleName: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sourceBindingId: string;
  readonly providerKey: string;
  readonly scanJobId: string;
  readonly admissionId: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROLE = /^sm_capture_[0-9a-f]{32}$/;
const PROVIDER = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * Prepare a pre-created, empty login for exactly one source job. This does not
 * create credentials, activate the role, start a process or authorize a cutover.
 * The caller must exclusively own an idle admin connection. A native
 * controller must independently establish host/process custody and
 * revalidate the grants and scope before activation and dispatch.
 */
export async function prepareCaptureRole(client: Client, request: CaptureRoleRequest): Promise<{ readonly roleOid: string }> {
  const { roleName, tenantId, workspaceId, sourceBindingId, providerKey, scanJobId, admissionId } = request;
  if (!ROLE.test(roleName) || ![tenantId, workspaceId, sourceBindingId, scanJobId, admissionId].every(value => UUID.test(value)) ||
      !PROVIDER.test(providerKey)) throw new Error('Invalid source capture role request');
  // Identifier is strictly allowlisted above; values remain query parameters.
  const identifier = `"${roleName}"`;
  try { await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); }
  catch { throw new Error('Source capture role preparation outcome unknown'); }
  let commitStarted = false;
  try {
    await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)",
      [tenantId, workspaceId]);
    const role = await client.query<{ oid: string; safe: boolean }>('SELECT oid::text, '
      + 'public.source_role_principal_safe(oid::bigint,rolname::text) AS safe FROM pg_catalog.pg_roles WHERE rolname=$1', [roleName]);
    if (role.rows.length !== 1 || !role.rows[0]!.safe) throw new Error('Source capture principal unavailable');
    const roleOid = role.rows[0]!.oid;
    const preflight = await client.query<{ sessions: string; database_connect: boolean; schema_create: boolean; table_access: boolean; sequence_access: boolean; role_settings: boolean; unsafe_function: boolean; safe_helpers_present: boolean }>(`
      SELECT (SELECT count(*)::text FROM pg_catalog.pg_stat_activity WHERE usename=$1) AS sessions,
        pg_catalog.has_database_privilege($1,pg_catalog.current_database(),'CONNECT') AS database_connect,
        (pg_catalog.to_regprocedure('public.source_role_job_allowed(uuid,uuid)') IS NOT NULL AND
          pg_catalog.to_regprocedure('public.source_scoped_shared_row_allowed(uuid,uuid,uuid,text)') IS NOT NULL) AS safe_helpers_present,
        EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname NOT IN ('pg_catalog','information_schema')
          AND n.nspname NOT LIKE 'pg_%' AND pg_catalog.has_schema_privilege($1,n.oid,'CREATE')) AS schema_create,
        EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting cfg JOIN pg_catalog.pg_roles r ON r.oid=cfg.setrole
          WHERE r.rolname=$1) AS role_settings,
        EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'
            AND CASE WHEN c.relkind IN ('r','p','v','m','f') THEN
              (pg_catalog.has_table_privilege($1,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
               pg_catalog.has_any_column_privilege($1,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) ELSE false END) AS table_access,
        EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'
            AND CASE WHEN c.relkind='S' THEN pg_catalog.has_sequence_privilege($1,c.oid,'USAGE,SELECT,UPDATE') ELSE false END) AS sequence_access,
        EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%' AND p.prosecdef AND pg_catalog.has_function_privilege($1,p.oid,'EXECUTE')
            AND p.oid NOT IN (pg_catalog.to_regprocedure('public.source_role_job_allowed(uuid,uuid)'),
              pg_catalog.to_regprocedure('public.source_scoped_shared_row_allowed(uuid,uuid,uuid,text)'))) AS unsafe_function`, [roleName]);
    const facts = preflight.rows[0];
    if (facts === undefined || facts.sessions !== '0' || !facts.database_connect || !facts.safe_helpers_present || facts.schema_create || facts.table_access || facts.sequence_access || facts.role_settings || facts.unsafe_function) {
      throw new Error('Source capture principal is not pristine');
    }
    // Preparation does not claim the queue delivery. It only binds a role to
    // a published command whose durable job and source still agree.
    const command = await client.query<{ id: string }>(`
      SELECT j.id::text FROM public.scan_jobs j
      JOIN public.source_bindings b ON b.id=j.source_binding_id AND b.tenant_id=j.tenant_id AND b.workspace_id=j.workspace_id
      JOIN public.source_catalog_entries c ON c.id=b.source_catalog_entry_id
      JOIN public.scan_policies p ON p.id=j.scan_policy_id AND p.tenant_id=j.tenant_id
        AND p.workspace_id=j.workspace_id AND p.source_binding_id=j.source_binding_id
      JOIN public.outbox_events o ON o.id=j.id AND o.tenant_id=j.tenant_id AND o.workspace_id=j.workspace_id
      WHERE j.id=$1::uuid AND j.tenant_id=$2::uuid AND j.workspace_id=$3::uuid AND j.source_binding_id=$4::uuid
        AND j.status='ENQUEUED' AND b.status='ENABLED' AND b.deleted_at IS NULL AND c.provider_key=$5
        AND o.message_kind='COMMAND' AND o.event_type='ingestion.scan.execute' AND o.schema_version=1 AND o.status='PUBLISHED'
        AND jsonb_typeof(o.payload)='object' AND jsonb_typeof(o.payload->'sourceQuery')='object'
        AND o.payload->>'tenantId'=j.tenant_id::text AND o.payload->>'workspaceId'=j.workspace_id::text
        AND o.payload->>'scanJobId'=j.id::text AND o.payload->>'sourceBindingId'=b.id::text
        AND o.payload->>'interestId'=b.interest_id::text AND o.payload->>'scanPolicyId'=p.id::text
        AND o.payload->>'providerKey'=c.provider_key AND o.payload->'sourceQuery'->>'mode' IN ('search','listing','account_feed','thread','url')
        AND length(trim(o.payload->'sourceQuery'->>'query'))>0 FOR SHARE OF j,b,c,p,o`,
    [scanJobId, tenantId, workspaceId, sourceBindingId, providerKey]);
    if (command.rows.length !== 1 || command.rows[0]!.id !== scanJobId) throw new Error('Source capture command unavailable');
    await client.query(`GRANT USAGE ON SCHEMA public TO ${identifier}`);
    await client.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON public.source_scan_admissions,public.scan_leases TO ${identifier}`);
    await client.query(`GRANT SELECT ON public.cursor_checkpoints TO ${identifier}`);
    await client.query(`GRANT SELECT,INSERT,UPDATE ON public.source_observation_batches TO ${identifier}`);
    await client.query(`GRANT SELECT,INSERT ON public.source_observation_inbox TO ${identifier}`);
    await client.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text),
      public.source_active_admission_matches(uuid,uuid,uuid,uuid),public.source_scan_cursor_generation(uuid,uuid,uuid,text,uuid,uuid),
      public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid),
      public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text),public.source_active_job_admission_matches(uuid,uuid,uuid),
      public.source_projection_scope_matches(uuid,uuid,uuid,text),public.source_observation_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid),
      public.source_expected_admission_id(uuid,uuid,uuid,text,uuid)
      TO ${identifier}`);
    const inserted = await client.query<{ role_oid: string }>('INSERT INTO public.source_scan_role_scopes '
      + '(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key,bound_scan_job_id,bound_admission_id) '
      + 'VALUES ($1::bigint,$2,$3::uuid,$4::uuid,$5::uuid,$6,$7::uuid,$8::uuid) RETURNING role_oid::text',
    [roleOid, roleName, tenantId, workspaceId, sourceBindingId, providerKey, scanJobId, admissionId]);
    if (inserted.rows.length !== 1 || inserted.rows[0]!.role_oid !== roleOid) throw new Error('Source capture mapping unavailable');
    commitStarted = true;
    await client.query('COMMIT');
    return { roleOid };
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch { throw new Error('Source capture role preparation outcome unknown'); }
    if (commitStarted) throw new Error('Source capture role preparation outcome unknown');
    throw error;
  }
}
