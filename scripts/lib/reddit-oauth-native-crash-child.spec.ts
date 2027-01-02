import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { FixedClock } from '@social-monitor/shared-kernel';
import { defaultPostgresRuntimePoolConfig, PostgresRuntimePoolRegistry } from '@social-monitor/platform-persistence';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { guardPostgresPoolCommitAcknowledgements } from '../../libs/platform/persistence/src/postgres-runtime-pool-commit-ack';
import { preparedFixture, preparedScope } from './reddit-oauth-prepared.spec-support';
import { planRedditOAuthPrepared } from './reddit-oauth-prepared-plan';
import { redditOAuthPartitionKey, type RedditOAuthNativeManifest } from './reddit-oauth-native-manifest';
import { writeRedditOAuthPreparedWithReceipt } from './reddit-oauth-native-writer';

const url=process.env.REDDIT_OAUTH_CRASH_CHILD_URL;
const crashTest=url===undefined?it.skip:it;
crashTest('dies immediately after the real transaction commits',async()=>{
  const target=new URL(url!);
  if(target.hostname!=='127.0.0.1'||!target.port||target.port==='5432'||target.pathname!=='/reddit_oauth_test'||target.username!=='social_monitor_collection_v2')throw new Error('Dedicated test cluster required');
  const before=process.env.REDDIT_OAUTH_CRASH_BEFORE_COMMIT==='1';
  const fixture=before?preparedFixture(['t3_before01'],preparedScope,'t3_before01'):
    preparedFixture(['t3_rcpt01','t3_rcpt02'],preparedScope,'t3_rcpt01'),plan=planRedditOAuthPrepared(fixture);
  const config=Buffer.from('{"mode":"search","query":"fixture"}');
  const partition={key:redditOAuthPartitionKey(plan.datasetSha256,preparedScope,plan.day,plan.selectedIds),day:plan.day,
    selectedIds:plan.selectedIds,eligibilityBatchIndexes:[0],planSha256:plan.planSha256};
  const manifest={schemaVersion:1,mode:'reddit-oauth-prepared',scope:preparedScope,datasetSha256:plan.datasetSha256,eligibilityManifestSha256:plan.eligibilityManifestSha256,
    overridesSha256:plan.overridesSha256!,bindingConfigSha256:createHash('sha256').update(config).digest('hex'),
    scanPolicy:{id:'00000000-0000-7000-8000-000000000005',intervalSeconds:60,freshnessSeconds:120,retryBudget:2},partitions:[partition]} as RedditOAuthNativeManifest;
  const Client=loadPrismaRuntimeClient<new(options:{adapter:PrismaPg})=>{$disconnect():Promise<void>}>();
  const registry=new PostgresRuntimePoolRegistry({createPool:config=>guardPostgresPoolCommitAcknowledgements(new Pool({...config,min:0,max:1,application_name:'oauth-crash-fixture'})),
    createAdapter:pool=>new PrismaPg(pool,{schema:'public',disposeExternalPool:false})});
  const lease=await registry.acquire(defaultPostgresRuntimePoolConfig(url!,'ingestion-worker'),Client);
  await writeRedditOAuthPreparedWithReceipt({plan,manifest,configBytes:config,
    attemptId:before?'20261227T010205Z-22222222-2222-2222-2222-222222222222':
      '20261227T010204Z-11111111-1111-1111-1111-111111111111',connection:lease.client as never,
    ids:{generate:randomUUID},clock:new FixedClock(new Date('2026-12-30T00:00:00Z'))});
  process.kill(process.pid,'SIGKILL');
},20_000);
