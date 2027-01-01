import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { defaultPostgresRuntimePoolConfig, PostgresRuntimePoolRegistry } from '@social-monitor/platform-persistence';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { guardPostgresPoolCommitAcknowledgements } from '../../libs/platform/persistence/src/postgres-runtime-pool-commit-ack';
import { assertNativeOAuthWriter } from './reddit-oauth-native-writer.postgres-support';
import { assertOAuthCommitBoundary } from './reddit-oauth-commit-boundary.postgres-support';
import { preparedFixture, preparedScope } from './reddit-oauth-prepared.spec-support';
import { planRedditOAuthPrepared } from './reddit-oauth-prepared-plan';
import { redditOAuthPartitionKey, type RedditOAuthNativeManifest } from './reddit-oauth-native-manifest';
import { writeRedditOAuthPreparedWithReceipt } from './reddit-oauth-native-writer';
import { randomUUID } from 'node:crypto';
import { FixedClock } from '@social-monitor/shared-kernel';


const url=process.env.REDDIT_OAUTH_V2_ISOLATED_DATABASE_URL;
const testV2=url===undefined?it.skip:it;
testV2('native OAuth writer honors exact v2 guard in a disposable PostgreSQL cluster',async()=>{
  const target=new URL(url!);
  if(target.hostname!=='127.0.0.1'||!target.port||target.port==='5432'||target.pathname!=='/reddit_oauth_test')throw new Error('Dedicated test cluster required');
  const admin=new Pool({connectionString:url,max:1});
  let lease:Awaited<ReturnType<PostgresRuntimePoolRegistry['acquire']>>|undefined;
  try {
    const empty=await admin.query("SELECT (SELECT count(*) FROM pg_tables WHERE schemaname='public') AS tables, (SELECT count(*) FROM pg_roles WHERE rolname LIKE 'social_monitor_%') AS roles");
    expect(empty.rows[0]).toEqual({tables:'0',roles:'0'});
    const body=await readFile(join(process.cwd(),'scripts/backfill/rss-current-postgres-boundary-20261007/guard-body.sql'),'utf8');
    expect(createHash('sha256').update(body).digest('hex')).toBe('e3baba5e3f65abdebd469c743a6042c0f4f5a28555de952371d6a4c1906d6782');
    const password=randomBytes(24).toString('hex');
    await admin.query(`CREATE ROLE social_monitor_public_schema_owner NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS;
      CREATE ROLE social_monitor_collection_v2 LOGIN NOSUPERUSER NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${password}' VALID UNTIL '${new Date(Date.now()+10*60_000).toISOString()}';
      ALTER SCHEMA public OWNER TO social_monitor_public_schema_owner;
      CREATE TABLE source_items (id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,source_binding_id uuid NOT NULL,
        provider_key text NOT NULL,provider_item_id text NOT NULL,canonical_url text NOT NULL,title text NOT NULL,body text NOT NULL,
        author_handle text,published_at timestamptz NOT NULL,observed_at timestamptz NOT NULL,last_observed_at timestamptz,
        content_updated_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),content_hash text NOT NULL,provider_content_hash text,
        metadata jsonb NOT NULL,raw_pointer text,schema_version integer NOT NULL DEFAULT 1,UNIQUE (tenant_id,workspace_id,provider_key,provider_item_id));
      CREATE TYPE "FeedItemStatus" AS ENUM ('VISIBLE','HIDDEN');
      CREATE TABLE feed_items (id uuid PRIMARY KEY,tenant_id uuid,workspace_id uuid,interest_id uuid,source_item_id uuid,
        source_binding_id uuid,provider_key text,dedupe_key text,canonical_url text,title text,body_preview text,author_handle text,
        published_at timestamptz,observed_at timestamptz,status "FeedItemStatus",created_at timestamptz DEFAULT now(),updated_at timestamptz NOT NULL,
        provider_metadata jsonb,UNIQUE (tenant_id,interest_id,dedupe_key));
      CREATE TABLE source_item_engagement_snapshots (tenant_id uuid,workspace_id uuid,source_item_id uuid,provider_key text,
        score bigint,comments bigint,likes bigint,reposts bigint,replies bigint,quotes bigint,bookmarks bigint,impressions bigint,views bigint,
        points bigint,stars bigint,forks bigint,stars_gained bigint,provider_rank integer,upvote_ratio_bps integer,metrics_hash text,
        first_observed_at timestamptz,last_observed_at timestamptz,last_changed_at timestamptz,last_observation_at timestamptz,
        next_observation_due_at timestamptz,schema_version integer,created_at timestamptz,updated_at timestamptz,PRIMARY KEY (tenant_id,workspace_id,source_item_id));
      CREATE TABLE feed_signal_baseline_samples (id uuid PRIMARY KEY,tenant_id uuid NOT NULL,workspace_id uuid NOT NULL,interest_id uuid,feed_item_id uuid NOT NULL,
        provider_key text,source_key text,content_type text,strength double precision,published_at timestamptz,observed_at timestamptz,
        created_at timestamptz DEFAULT now(),updated_at timestamptz,UNIQUE (tenant_id,workspace_id,feed_item_id));
      ALTER TABLE source_items OWNER TO social_monitor_public_schema_owner;
      ALTER TABLE feed_items OWNER TO social_monitor_public_schema_owner;
      ALTER TABLE feed_signal_baseline_samples OWNER TO social_monitor_public_schema_owner;
      GRANT USAGE ON SCHEMA public TO social_monitor_collection_v2;
      GRANT SELECT,INSERT ON source_items,feed_items TO social_monitor_collection_v2;
      GRANT SELECT ON source_item_engagement_snapshots TO social_monitor_collection_v2;
      GRANT SELECT,INSERT,UPDATE,DELETE ON feed_signal_baseline_samples TO social_monitor_collection_v2;`);
    for(const table of ['source_items','feed_items'])await admin.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
      CREATE POLICY fixture_workspace ON ${table} USING (tenant_id::text=current_setting('social_monitor.tenant_id',true)
        AND workspace_id::text=current_setting('social_monitor.workspace_id',true)) WITH CHECK
        (tenant_id::text=current_setting('social_monitor.tenant_id',true) AND workspace_id::text=current_setting('social_monitor.workspace_id',true))`);
    const oid=(await admin.query("SELECT oid FROM pg_roles WHERE rolname='social_monitor_collection_v2'")).rows[0].oid;
    await admin.query(`CREATE FUNCTION public.social_monitor_current_source_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY INVOKER
      SET search_path=pg_catalog AS $guard$${body}$guard$;
      ALTER FUNCTION public.social_monitor_current_source_guard() OWNER TO social_monitor_public_schema_owner;
      REVOKE ALL ON FUNCTION public.social_monitor_current_source_guard() FROM PUBLIC`);
    for(const table of ['source_items','feed_items'])await admin.query(`CREATE TRIGGER social_monitor_current_source_rows BEFORE INSERT OR UPDATE OR DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION public.social_monitor_current_source_guard('${oid}');
      CREATE TRIGGER social_monitor_current_source_truncate BEFORE TRUNCATE ON ${table}
      FOR EACH STATEMENT EXECUTE FUNCTION public.social_monitor_current_source_guard('${oid}');
      ALTER TABLE ${table} ENABLE ALWAYS TRIGGER social_monitor_current_source_rows;
      ALTER TABLE ${table} ENABLE ALWAYS TRIGGER social_monitor_current_source_truncate`);
    const writerUrl=new URL(url!);writerUrl.username='social_monitor_collection_v2';writerUrl.password=password;
    const Client=loadPrismaRuntimeClient<new(options:{adapter:PrismaPg})=>{$disconnect():Promise<void>}>();
    const registry=new PostgresRuntimePoolRegistry({createPool:config=>guardPostgresPoolCommitAcknowledgements(new Pool({...config,min:0,max:1})),
      createAdapter:pool=>new PrismaPg(pool,{schema:'public',disposeExternalPool:false})});
    lease=await registry.acquire(defaultPostgresRuntimePoolConfig(writerUrl.toString(),'ingestion-worker'),Client);
    const run=await assertNativeOAuthWriter(admin,lease.client as never,'social_monitor_collection_v2',false);
    await admin.query('ALTER TABLE feed_items DISABLE TRIGGER social_monitor_current_source_rows');
    await admin.query("UPDATE feed_items SET status='HIDDEN' WHERE source_item_id IN (SELECT id FROM source_items WHERE provider_item_id='reddit:t3_native02')");
    await admin.query('ALTER TABLE feed_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows');
    const beforeHidden=(await admin.query('SELECT (SELECT count(*) FROM source_items)::int AS sources,(SELECT count(*) FROM feed_items)::int AS feeds')).rows[0];
    await expect(run()).rejects.toThrow('Reddit recovery feed identity conflicts with another source');
    expect((await admin.query('SELECT (SELECT count(*) FROM source_items)::int AS sources,(SELECT count(*) FROM feed_items)::int AS feeds')).rows[0]).toEqual(beforeHidden);
    expect((await admin.query("SELECT f.status FROM feed_items f JOIN source_items s ON s.id=f.source_item_id WHERE s.provider_item_id='reddit:t3_native02'")).rows[0].status).toBe('HIDDEN');
    await admin.query('ALTER TABLE feed_items DISABLE TRIGGER social_monitor_current_source_rows');
    await admin.query("UPDATE feed_items SET status='VISIBLE' WHERE source_item_id IN (SELECT id FROM source_items WHERE provider_item_id='reddit:t3_native02')");
    await admin.query('ALTER TABLE feed_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows');
    expect((await admin.query('SELECT count(*) FROM feed_signal_baseline_samples')).rows[0].count).toBe('2');
    const before=(await admin.query("SELECT id,title,body,content_hash FROM source_items WHERE provider_item_id='reddit:t3_native01'")).rows[0];
    // Stage a missing feed in the disposable fixture, then restore the exact guard before invoking the writer.
    await admin.query('ALTER TABLE feed_items DISABLE TRIGGER social_monitor_current_source_rows');
    await admin.query('DELETE FROM feed_items WHERE source_item_id=$1',[before.id]);
    await admin.query('ALTER TABLE feed_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows');
    await expect(run()).resolves.toMatchObject({inserted:0,alreadyPresent:1,repaired:1,projected:1});
    expect((await admin.query('SELECT id,title,body,content_hash FROM source_items WHERE id=$1',[before.id])).rows[0]).toEqual(before);
    await admin.query('ALTER TABLE source_items DISABLE TRIGGER social_monitor_current_source_rows');
    // The same pinned role check must refuse a changed production guard before writing.
    await expect(run()).rejects.toThrow('Finite collection role is unavailable');
    const roleRows=await admin.query("SELECT count(*) FROM source_items WHERE provider_item_id LIKE 'reddit:t3_native%'");
    expect(roleRows.rows[0].count).toBe('2');
    await admin.query('ALTER TABLE source_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows');
    await admin.query(await readFile(join(process.cwd(),'ops/deploy/production-runtime/reddit-oauth-prepared/receipt-candidate.sql'),'utf8'));
    const fixture=preparedFixture(['t3_rcpt01','t3_rcpt02'],preparedScope,'t3_rcpt01'),plan=planRedditOAuthPrepared(fixture);
    const config=Buffer.from('{"mode":"search","query":"fixture"}');
    const partition={key:redditOAuthPartitionKey(plan.datasetSha256,preparedScope,plan.day,plan.selectedIds),day:plan.day,
      selectedIds:plan.selectedIds,eligibilityBatchIndexes:[0],planSha256:plan.planSha256};
    const manifest={schemaVersion:1,mode:'reddit-oauth-prepared',scope:preparedScope,datasetSha256:plan.datasetSha256,eligibilityManifestSha256:plan.eligibilityManifestSha256,
      overridesSha256:plan.overridesSha256!,bindingConfigSha256:createHash('sha256').update(config).digest('hex'),
      scanPolicy:{id:'00000000-0000-7000-8000-000000000005',intervalSeconds:60,freshnessSeconds:120,retryBudget:2},partitions:[partition]} as RedditOAuthNativeManifest;
    const attemptId='20261227T010204Z-11111111-1111-1111-1111-111111111111';
    const write=()=>writeRedditOAuthPreparedWithReceipt({plan,manifest,configBytes:config,attemptId,connection:lease!.client as never,
      ids:{generate:randomUUID},clock:new FixedClock(new Date('2026-12-30T00:00:00Z'))});
    // No registration means no receipt and the entire write transaction rolls back.
    await expect(write()).rejects.toThrow();
    expect((await admin.query("SELECT count(*) FROM source_items WHERE provider_item_id LIKE 'reddit:t3_rcpt%'")).rows[0].count).toBe('0');
    // The transactional receipt refuses a feed effect lacking its paired
    // baseline before COMMIT, rather than creating an unrecoverable seal.
    const incomplete=await admin.connect();
    try {
      await incomplete.query('BEGIN');
      await incomplete.query(`INSERT INTO social_monitor_oauth_receipt.admissions
        (attempt_id,writer_oid,manifest_sha256,partition_key,plan_sha256,tenant_id,workspace_id,interest_id,binding_id,day,selected_ids)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,['20261227T010206Z-33333333-3333-3333-3333-333333333333',oid,
        'd'.repeat(64),'e'.repeat(64),'f'.repeat(64),preparedScope.tenantId,preparedScope.workspaceId,
        preparedScope.interestId,preparedScope.sourceBindingId,plan.day,['reddit:t3_test01']]);
      await incomplete.query('INSERT INTO social_monitor_oauth_receipt.active_writer VALUES($1,$2)',
        [oid,'20261227T010206Z-33333333-3333-3333-3333-333333333333']);
      await incomplete.query("INSERT INTO social_monitor_oauth_receipt.effects VALUES($1,txid_current(),'feed',$2,NULL,$3)",
        ['20261227T010206Z-33333333-3333-3333-3333-333333333333',randomUUID(),'a'.repeat(64)]);
      await incomplete.query('SET LOCAL SESSION AUTHORIZATION social_monitor_collection_v2');
      await incomplete.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)",
        [preparedScope.tenantId,preparedScope.workspaceId]);
      await expect(incomplete.query('SELECT social_monitor_oauth_receipt.finish($1,$2,$3,1,0,0,1,1)',
        ['20261227T010206Z-33333333-3333-3333-3333-333333333333','e'.repeat(64),'f'.repeat(64)])).rejects.toThrow('OAuth effect counts mismatch');
      await incomplete.query('ROLLBACK');
    } finally {incomplete.release();}
    const roleProbe=new Pool({connectionString:writerUrl.toString(),max:1});
    try {
      await expect(roleProbe.query('SELECT social_monitor_oauth_receipt.register_admission(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)')).rejects.toThrow();
      await expect(roleProbe.query('DELETE FROM social_monitor_oauth_receipt.effects')).rejects.toThrow();
    } finally {await roleProbe.end();}
    const register=()=>admin.query('SELECT social_monitor_oauth_receipt.register_admission($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS status',
      [attemptId,'a'.repeat(64),partition.key,plan.planSha256,preparedScope.tenantId,preparedScope.workspaceId,
        preparedScope.interestId,preparedScope.sourceBindingId,plan.day,plan.selectedIds.map(id=>'reddit:'+id)]);
    await expect(register()).rejects.toThrow(); // an open role cannot be admitted
    await admin.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
    await expect(register()).rejects.toThrow(); // an already-open backend still blocks registration
    await lease.close();lease=undefined;
    expect((await register()).rows[0].status).toBe('registered');
    await expect(register()).rejects.toThrow(); // consumed partition cannot be registered twice
    await admin.query(`ALTER ROLE social_monitor_collection_v2 LOGIN VALID UNTIL '${new Date(Date.now()+10*60_000).toISOString()}'`);
    lease=await registry.acquire(defaultPostgresRuntimePoolConfig(writerUrl.toString(),'ingestion-worker'),Client);
    await admin.query('ALTER TABLE feed_signal_baseline_samples DISABLE TRIGGER social_monitor_oauth_effect');
    await expect(write()).rejects.toThrow();
    expect((await admin.query("SELECT count(*) FROM source_items WHERE provider_item_id LIKE 'reddit:t3_rcpt%'")).rows[0].count).toBe('0');
    expect((await admin.query('SELECT count(*) FROM social_monitor_oauth_receipt.effects WHERE attempt_id=$1',[attemptId])).rows[0].count).toBe('0');
    await admin.query('ALTER TABLE feed_signal_baseline_samples ENABLE ALWAYS TRIGGER social_monitor_oauth_effect');
    await lease.close();lease=undefined;
    const child=spawnSync(process.execPath,[join(process.cwd(),'node_modules/jest/bin/jest.js'),'--runInBand',
      '--runTestsByPath','scripts/lib/reddit-oauth-native-crash-child.spec.ts'],{cwd:process.cwd(),encoding:'utf8',timeout:15000,
      env:{...process.env,NODE_OPTIONS:'--experimental-vm-modules',REDDIT_OAUTH_CRASH_CHILD_URL:writerUrl.toString()}});
    expect(child.signal).toBe('SIGKILL');
    await admin.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='social_monitor_collection_v2' AND pid<>pg_backend_pid()");
    await admin.query('SELECT social_monitor_oauth_receipt.close_admission($1)',[attemptId]);
    await expect(admin.query('SELECT social_monitor_oauth_receipt.close_admission($1)',[attemptId])).rejects.toThrow();
    const receipt=await admin.query(`SELECT c.selected,c.inserted,c.projected,c.baseline,
      count(*) FILTER(WHERE e.kind='source')::int AS sources,count(*) FILTER(WHERE e.kind='feed')::int AS feeds,
      count(*) FILTER(WHERE e.kind='baseline')::int AS baselines,
      bool_and(e.transaction_id=c.transaction_id) AS same_transaction
      FROM social_monitor_oauth_receipt.commits c JOIN social_monitor_oauth_receipt.effects e USING(attempt_id)
      WHERE c.attempt_id=$1 GROUP BY c.attempt_id`,[attemptId]);
    expect(receipt.rows).toEqual([{selected:2,inserted:2,projected:2,baseline:2,sources:2,feeds:2,baselines:2,same_transaction:true}]);
    expect((await admin.query('SELECT count(*) FROM social_monitor_oauth_receipt.commits WHERE attempt_id=$1',[attemptId+'x'])).rows[0].count).toBe('0');
    await admin.query("SET TIME ZONE 'UTC'");
    const mismatches=async()=>Number((await admin.query(`SELECT count(*) FROM social_monitor_oauth_receipt.effects e
      JOIN source_items s ON s.id=e.item_id WHERE e.attempt_id=$1 AND e.kind='source'
      AND e.row_sha256<>encode(sha256(convert_to(to_jsonb(s)::text,'UTF8')),'hex')`,[attemptId])).rows[0].count);
    expect(await mismatches()).toBe(0);
    // Exercise the actual host SQL formatters against the receipt written by the
    // real writer. Only fixed host identities are rebound to this isolated DB;
    // the shell's unqualified production seal remains disabled.
    const guardPath=join(process.cwd(),'ops/deploy/production-runtime/reddit-oauth-prepared/native-writer-guard-candidate.sh');
    const verifyPath=join(process.cwd(),'ops/deploy/production-runtime/reddit-oauth-prepared/receipt-verify.sh');
    let guard=execFileSync('bash',['-c','source "$1"; reddit_oauth_native_writer_sql','fixture',guardPath],{encoding:'utf8'});
    const catalog=(await admin.query(`SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system_id,
      (SELECT oid FROM pg_database WHERE datname=current_database()) AS database_oid,
      'public.source_items'::regclass::oid AS source_oid,'public.feed_items'::regclass::oid AS feed_oid,
      encode(sha256(convert_to(pg_get_functiondef('public.social_monitor_current_source_guard()'::regprocedure),'UTF8')),'hex') AS guard_sha`)).rows[0];
    const swaps:Array<[string,string]>=[
      ["'34363338383300'","'"+Buffer.from(String(oid)+'\0').toString('hex')+"'"],
      ["'social_monitor'","'reddit_oauth_test'"],["'7688442011877063482'","'"+catalog.system_id+"'"],
      ['oid=21368','oid='+catalog.database_oid],['oid=21812','oid='+catalog.source_oid],['oid=21999','oid='+catalog.feed_oid],
      ['463883',String(oid)],["'7df095fe0eb11f4a07c47ee51856b2880caa55ec681b5c4d1cc4622fdbbb5142'","'"+catalog.guard_sha+"'"],
      ['00000000-0000-7000-8000-000000006101',preparedScope.tenantId],
      ['00000000-0000-7000-8000-000000006102',preparedScope.workspaceId],
      ['00000000-0000-7000-8000-000000006105',preparedScope.interestId],
      ['00000000-0000-7000-8000-000000006113',preparedScope.sourceBindingId],
    ];
    for(const [from,to] of swaps){expect(guard).toContain(from);guard=guard.split(from).join(to);}
    const verifier=await readFile(verifyPath,'utf8');
    const proofTemplate=verifier.match(/proof_sql="([\s\S]*?)"\n  guard_sql=/)?.[1];
    if(!proofTemplate)throw new Error('Native receipt proof template missing');
    const fields:Record<string,string>={ids:JSON.stringify(plan.selectedIds),attempt:attemptId,key:partition.key,
      plan:plan.planSha256,manifest:'a'.repeat(64),day:plan.day,tenant:preparedScope.tenantId,
      workspace:preparedScope.workspaceId,interest:preparedScope.interestId,binding:preparedScope.sourceBindingId};
    const proof=proofTemplate.replace(/\\"/g,'"').replace(/\$(ids|attempt|key|plan|manifest|day|tenant|workspace|interest|binding)\b/g,
      (_match,name:string)=>fields[name]);
    const format=(name:string,...values:string[])=>execFileSync('bash',['-c',`source "$1"; ${name} "${values.map((_,i)=>'$'+(i+2)).join('" "')}"`,
      'fixture',verifyPath,...values],{encoding:'utf8'});
    const sealSql=format('reddit_oauth_atomic_seal_sql',guard,proof,attemptId,partition.key,plan.planSha256,'a'.repeat(64));
    await admin.query(sealSql);
    const sealed=(await admin.query('SELECT seal_sha256 FROM social_monitor_oauth_receipt.completions WHERE attempt_id=$1',[attemptId])).rows[0]?.seal_sha256;
    expect(sealed).toMatch(/^[a-f0-9]{64}$/);
    const xminBefore=(await admin.query('SELECT xmin::text AS xmin FROM social_monitor_oauth_receipt.completions WHERE attempt_id=$1',[attemptId])).rows[0].xmin;
    const existingSql=format('reddit_oauth_atomic_existing_seal_sql',guard,proof,attemptId,partition.key,plan.planSha256,'a'.repeat(64));
    await expect(admin.query(existingSql)).resolves.toBeDefined();
    expect((await admin.query('SELECT xmin::text AS xmin FROM social_monitor_oauth_receipt.completions WHERE attempt_id=$1',[attemptId])).rows[0].xmin).toBe(xminBefore);
    const verifySql=format('reddit_oauth_atomic_verify_sql',guard,attemptId,partition.key,plan.planSha256,'a'.repeat(64),sealed);
    await expect(admin.query(verifySql)).resolves.toBeDefined();
    await admin.query('ALTER ROLE social_monitor_oauth_receipt_owner LOGIN');
    try {await expect(admin.query(verifySql)).rejects.toThrow();}
    finally {await admin.query('ALTER ROLE social_monitor_oauth_receipt_owner NOLOGIN');}
    await assertOAuthCommitBoundary(admin,writerUrl.toString(),async()=>{
      lease=await registry.acquire(defaultPostgresRuntimePoolConfig(writerUrl.toString(),'ingestion-worker'),Client);
      return lease.client as never;
    },async()=>{await lease?.close();lease=undefined;});

  } finally {await lease?.close();await admin.end();}
},600_000);
