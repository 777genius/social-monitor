import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { FixedClock } from '@social-monitor/shared-kernel';
import type { PrismaIngestionWorkerConnection } from '../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { preparedFixture, preparedScope } from './reddit-oauth-prepared.spec-support';
import { planRedditOAuthPrepared } from './reddit-oauth-prepared-plan';
import { redditOAuthPartitionKey, type RedditOAuthNativeManifest } from './reddit-oauth-native-manifest';
import { writeRedditOAuthPrepared } from './reddit-oauth-native-writer';

/** Requires a disposable cluster; tests the real role SQL and real serializable writer. */
export async function assertNativeOAuthWriter(pool:Pool,connection:Pick<PrismaIngestionWorkerConnection,'$transaction'>,role:string,repairFixture=true){
  const scope=preparedScope, config=Buffer.from('{"mode":"search","query":"fixture"}'),policyId='00000000-0000-7000-8000-000000000005';
  const catalogId='00000000-0000-7000-8000-000000000006';
  await pool.query(`CREATE TABLE tenants (id uuid,deleted_at timestamptz);
    CREATE TABLE workspaces (id uuid,tenant_id uuid,deleted_at timestamptz);
    CREATE TABLE interests (id uuid,tenant_id uuid,workspace_id uuid,status text,deleted_at timestamptz,query text);
    CREATE TABLE source_catalog_entries (id uuid,provider_key text);
    CREATE TABLE source_bindings (id uuid,tenant_id uuid,workspace_id uuid,interest_id uuid,status text,deleted_at timestamptz,source_catalog_entry_id uuid,config jsonb);
    CREATE TABLE scan_policies (id uuid,tenant_id uuid,workspace_id uuid,source_binding_id uuid,interval_seconds int,freshness_seconds int,retry_budget int)`);
  await pool.query('INSERT INTO tenants VALUES ($1,NULL)',[scope.tenantId]);
  await pool.query('INSERT INTO workspaces VALUES ($1,$2,NULL)',[scope.workspaceId,scope.tenantId]);
  await pool.query("INSERT INTO interests VALUES ($1,$2,$3,'ENABLED',NULL,'fixture interest')",[scope.interestId,scope.tenantId,scope.workspaceId]);
  await pool.query("INSERT INTO source_catalog_entries VALUES ($1,'reddit')",[catalogId]);
  await pool.query("INSERT INTO source_bindings VALUES ($1,$2,$3,$4,'ENABLED',NULL,$5,$6::jsonb)",[scope.sourceBindingId,scope.tenantId,scope.workspaceId,scope.interestId,catalogId,config.toString()]);
  await pool.query('INSERT INTO scan_policies VALUES ($1,$2,$3,$4,60,120,2)',[policyId,scope.tenantId,scope.workspaceId,scope.sourceBindingId]);
  await pool.query(`GRANT SELECT ON tenants,workspaces,interests,source_catalog_entries,source_bindings,scan_policies TO "${role}"`);
  const fixture=preparedFixture(['t3_native01','t3_native02'],scope,'t3_native01'),plan=planRedditOAuthPrepared(fixture);
  const partition={key:redditOAuthPartitionKey(plan.datasetSha256,scope,plan.day,plan.selectedIds),day:plan.day,
    selectedIds:plan.selectedIds,eligibilityBatchIndexes:[0],planSha256:plan.planSha256};
  const manifest={schemaVersion:1,mode:'reddit-oauth-prepared',scope,datasetSha256:plan.datasetSha256,
    eligibilityManifestSha256:plan.eligibilityManifestSha256,overridesSha256:plan.overridesSha256!,
    bindingConfigSha256:createHash('sha256').update(config).digest('hex'),
    scanPolicy:{id:policyId,intervalSeconds:60,freshnessSeconds:120,retryBudget:2},partitions:[partition]} as RedditOAuthNativeManifest;
  const run=()=>writeRedditOAuthPrepared({plan,manifest,configBytes:config,attemptId:'20261227T010203Z-11111111-1111-1111-1111-111111111111',
    connection,ids:{generate:randomUUID},clock:new FixedClock(new Date('2026-12-30T00:00:00Z'))});
  const count=async()=>Number((await pool.query("SELECT count(*) FROM source_items WHERE provider_item_id LIKE 'reddit:t3_native%'")).rows[0].count);
  await pool.query("UPDATE source_bindings SET config='{}'::jsonb");
  await expect(run()).rejects.toThrow();expect(await count()).toBe(0);
  await pool.query('UPDATE source_bindings SET config=$1::jsonb',[config.toString()]);
  await pool.query('UPDATE scan_policies SET retry_budget=3');
  await expect(run()).rejects.toThrow();expect(await count()).toBe(0);
  await pool.query('UPDATE scan_policies SET retry_budget=2');
  await pool.query("UPDATE source_bindings SET status='DISABLED'");
  await expect(run()).rejects.toThrow();expect(await count()).toBe(0);
  await pool.query("UPDATE source_bindings SET status='ENABLED'");
  await pool.query(`ALTER ROLE "${role}" VALID UNTIL '2000-01-01'`);
  await expect(run()).rejects.toThrow();expect(await count()).toBe(0);
  await pool.query(`ALTER ROLE "${role}" VALID UNTIL '${new Date(Date.now()+10*60_000).toISOString()}'`);
  await expect(run()).resolves.toMatchObject({selected:2,inserted:2,alreadyPresent:0,projected:2});
  await expect(run()).resolves.toMatchObject({selected:2,inserted:0,alreadyPresent:2,projected:0});
  if(!repairFixture)return run;
  await pool.query("DELETE FROM feed_items WHERE source_item_id IN (SELECT id FROM source_items WHERE provider_item_id='reddit:t3_native01')");
  await expect(run()).resolves.toMatchObject({selected:2,inserted:0,alreadyPresent:1,repaired:1,projected:1});
  return run;
}
