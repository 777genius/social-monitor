import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { FixedClock } from '@social-monitor/shared-kernel';
import type { PrismaIngestionWorkerConnection } from '../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { planRedditOAuthPrepared } from './reddit-oauth-prepared-plan';
import { readRedditOAuthNativeManifest, redditOAuthPartitionKey } from './reddit-oauth-native-manifest';
import { preparedFixture, preparedScope } from './reddit-oauth-prepared.spec-support';
import { writeRedditOAuthPreparedWithReceipt } from './reddit-oauth-native-writer';

/** Synthetic v2 role fixture; models an acknowledgement lost after the real COMMIT. */
export async function assertOAuthCommitBoundary(admin: Pool, writerUrl: string,
  getWriter: () => Promise<Pick<PrismaIngestionWorkerConnection, '$transaction'>>, closeWriter: () => Promise<void>) {
  const scope = preparedScope;
  const config = Buffer.from(JSON.stringify({mode:'search',query:'fixture',scanPasses:Array.from({length:47},(_, i)=>
    ({mode:'search',query:`synthetic lane ${i}`,maxItems:100}))}));
  const roster = Array.from({length:6470},(_, i)=>`t3_bd${String(i).padStart(5,'0')}`);
  const fixture = preparedFixture(roster);
  const dayCounts = [697, 662, 889, 813, 854, 794, 839, 922];
  const dayRoster: string[][] = [];
  let position = 0;
  for (const count of dayCounts) { dayRoster.push(roster.slice(position, position + count)); position += count; }
  const datasetDoc = JSON.parse(fixture.dataset.toString());
  dayRoster.forEach((ids, day) => ids.forEach(id => {
    const index = Number(id.slice(-5)); datasetDoc.posts[index].post.created_utc = 1797681600 + day * 86400;
  }));
  const dataset = Buffer.from(JSON.stringify(datasetDoc)), datasetSha256 = createHash('sha256').update(dataset).digest('hex');
  const batches = new Map<number, Buffer>();
  for (const [index, original] of fixture.eligibilityBatches) {
    const batch = JSON.parse(original.toString()); batch.datasetSha256 = datasetSha256;
    batches.set(index, Buffer.from(JSON.stringify(batch)));
  }
  const checkpoint = JSON.parse(fixture.eligibilityManifest.toString()); checkpoint.datasetSha256 = datasetSha256;
  checkpoint.batches.forEach((item: {index:number;sha256:string}) => { item.sha256 = createHash('sha256').update(batches.get(item.index)!).digest('hex'); });
  const eligibilityManifest = Buffer.from(JSON.stringify(checkpoint));
  const overrides = Buffer.from(JSON.stringify({kind:'REDDIT_CURRENT_BODY_RECHECK',datasetSha256,records:[]}));
  const input = {...fixture,dataset,datasetSha256,eligibilityBatches:batches,eligibilityManifest,
    eligibilityManifestSha256:createHash('sha256').update(eligibilityManifest).digest('hex'),
    overrides,overridesSha256:createHash('sha256').update(overrides).digest('hex')};
  const selected: {day:string;ids:string[]}[] = [];
  dayRoster.forEach((ids, day)=>{
    for(let i=0;i<ids.length;i+=100)selected.push({day:`2026-12-${19+day}`,ids:ids.slice(i,i+100)});
  });
  expect(selected).toHaveLength(68);
  const plans = selected.map(part=>planRedditOAuthPrepared({...input,day:part.day,selectedIds:part.ids}));
  const partitions = plans.map(plan => ({ key: redditOAuthPartitionKey(plan.datasetSha256, scope, plan.day, plan.selectedIds),
    day: plan.day, selectedIds: plan.selectedIds, eligibilityBatchIndexes: [...new Set(plan.selectedIds.map(id => Math.floor(roster.indexOf(id)/100)))].sort((a,b)=>a-b), planSha256: plan.planSha256 }));
  const rawManifest = { schemaVersion:1, mode:'reddit-oauth-prepared', scope, datasetSha256: input.datasetSha256, eligibilityManifestSha256: input.eligibilityManifestSha256,
    overridesSha256: input.overridesSha256, bindingConfigSha256: createHash('sha256').update(config).digest('hex'),
    scanPolicy: { id: '00000000-0000-7000-8000-000000000005', intervalSeconds: 60, freshnessSeconds: 120, retryBudget: 2 },
    partitions };
  const manifestBytes=Buffer.from(JSON.stringify(rawManifest));
  const manifest=readRedditOAuthNativeManifest(manifestBytes,createHash('sha256').update(manifestBytes).digest('hex'),new Date('2026-12-30T00:00:00Z'));
  expect(new Set(manifest.partitions.flatMap(part=>part.selectedIds))).toEqual(new Set(roster));
  expect(dayCounts.map((_,i)=>manifest.partitions.filter(part=>part.day===`2026-12-${19+i}`).reduce((sum,part)=>sum+part.selectedIds.length,0))).toEqual(dayCounts);
  expect(manifest.partitions.reduce((sum,part)=>sum+part.selectedIds.length,0)).toBe(6470);
  expect(JSON.parse(config.toString()).scanPasses).toHaveLength(47);
  const originalConfig=(await admin.query('SELECT config FROM source_bindings WHERE id=$1',[scope.sourceBindingId])).rows[0].config;
  await admin.query('UPDATE source_bindings SET config=$1::jsonb WHERE id=$2',[config.toString(),scope.sourceBindingId]);
  await admin.query(`CREATE TABLE cursor_checkpoints (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_id uuid NOT NULL,
    source_binding_id uuid NOT NULL, cursor_payload jsonb NOT NULL, UNIQUE (tenant_id,source_binding_id));
    ALTER TABLE cursor_checkpoints ENABLE ROW LEVEL SECURITY; ALTER TABLE cursor_checkpoints FORCE ROW LEVEL SECURITY;
    CREATE POLICY cursor_scope ON cursor_checkpoints USING (tenant_id::text=current_setting('social_monitor.tenant_id',true)
      AND workspace_id::text=current_setting('social_monitor.workspace_id',true));
    GRANT SELECT ON cursor_checkpoints TO social_monitor_collection_v2`);
  await admin.query('INSERT INTO cursor_checkpoints VALUES ($1,$2,$3,$4,$5::jsonb)',
    [randomUUID(), scope.tenantId, scope.workspaceId, scope.sourceBindingId, JSON.stringify({ cursor: 'live-cursor-before' })]);
  const cursor = async () => (await admin.query('SELECT * FROM cursor_checkpoints WHERE source_binding_id=$1', [scope.sourceBindingId])).rows;
  const before = await cursor();
  const counts = async () => (await admin.query(`SELECT
    (SELECT count(*)::int FROM source_items WHERE provider_item_id LIKE 'reddit:t3_bd%') AS sources,
    (SELECT count(*)::int FROM feed_items WHERE canonical_url LIKE '%/comments/bd%') AS feeds`)).rows[0];
  const manifestHash=createHash('sha256').update(manifestBytes).digest('hex');
  for(let index=0;index<plans.length;index++) {
    const plan=plans[index]!, part=partitions[index]!;
    const attemptId=`20261227T010205Z-${String(index).padStart(8,'0')}-2222-2222-2222-222222222222`;
    await closeWriter();
    await admin.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
    const registered=await admin.query('SELECT social_monitor_oauth_receipt.register_admission($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS status',
      [attemptId,manifestHash,part.key,plan.planSha256,scope.tenantId,scope.workspaceId,scope.interestId,scope.sourceBindingId,plan.day,plan.selectedIds.map(id=>'reddit:'+id)]);
    expect(registered.rows[0].status).toBe('registered');
    await admin.query(`ALTER ROLE social_monitor_collection_v2 LOGIN VALID UNTIL '${new Date(Date.now()+10*60_000).toISOString()}'`);
    const connection=await getWriter();
    let calls=0;
    const writer=index===0?{ $transaction: async (...args:unknown[])=>{
      calls++; await Reflect.apply(connection.$transaction,connection,args);
      throw new Error('synthetic acknowledgement lost after COMMIT');
    }} as unknown as typeof connection:connection;
    const write=()=>writeRedditOAuthPreparedWithReceipt({plan,manifest,configBytes:config,attemptId,connection:writer,
      ids:{generate:randomUUID},clock:new FixedClock(new Date('2026-12-30T00:00:00Z'))});
    if(index===0){await expect(write()).rejects.toThrow('synthetic acknowledgement lost after COMMIT');expect(calls).toBe(1);}
    else {const result=await write();expect(result.inserted+result.alreadyPresent+result.repaired).toBe(plan.selectedIds.length);}
    await closeWriter();
    await admin.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
    await admin.query('SELECT social_monitor_oauth_receipt.close_admission($1)',[attemptId]);
    const receipt=await admin.query('SELECT selected,inserted,projected,baseline FROM social_monitor_oauth_receipt.commits WHERE attempt_id=$1',[attemptId]);
    expect(receipt.rows).toEqual([{selected:plan.selectedIds.length,inserted:plan.selectedIds.length,
      projected:plan.selectedIds.length,baseline:plan.selectedIds.length}]);
    const seal=(await admin.query('SELECT social_monitor_oauth_receipt.seal_completion($1,$2,$3,$4) AS seal',
      [attemptId,manifestHash,part.key,plan.planSha256])).rows[0].seal;
    expect((await admin.query('SELECT social_monitor_oauth_receipt.verify_completion($1,$2,$3,$4,$5) AS ok',
      [attemptId,manifestHash,part.key,plan.planSha256,seal])).rows[0].ok).toBe(true);
    if(index===0){expect(await counts()).toEqual({sources:plan.selectedIds.length,feeds:plan.selectedIds.length});
      await expect(admin.query('SELECT social_monitor_oauth_receipt.register_admission($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [attemptId,manifestHash,part.key,plan.planSha256,scope.tenantId,scope.workspaceId,scope.interestId,scope.sourceBindingId,plan.day,plan.selectedIds.map(id=>'reddit:'+id)])).rejects.toThrow();}
  }
  // Distinct qualified partitions exercise the real receipt path for an existing
  // single item, then for a missing feed without registering a partition twice.
  for(const [caseNo,ids] of [[0,[roster[0]!]], [1,[roster[0]!,roster[1]!]]] as const) {
    if(caseNo===1){
      await admin.query('ALTER TABLE feed_items DISABLE TRIGGER social_monitor_current_source_rows');
      try {
        await admin.query("DELETE FROM feed_signal_baseline_samples WHERE feed_item_id IN (SELECT f.id FROM feed_items f JOIN source_items s ON s.id=f.source_item_id WHERE s.provider_item_id=$1)",['reddit:'+roster[0]]);
        await admin.query("DELETE FROM feed_items WHERE source_item_id IN (SELECT id FROM source_items WHERE provider_item_id=$1)",['reddit:'+roster[0]]);
      } finally {await admin.query('ALTER TABLE feed_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows');}
    }
    const plan=planRedditOAuthPrepared({...input,day:'2026-12-19',selectedIds:ids});
    const part={key:redditOAuthPartitionKey(plan.datasetSha256,scope,plan.day,plan.selectedIds),day:plan.day,
      selectedIds:plan.selectedIds,eligibilityBatchIndexes:[0],planSha256:plan.planSha256};
    const bytes=Buffer.from(JSON.stringify({...rawManifest,partitions:[part]}));
    const digest=createHash('sha256').update(bytes).digest('hex');
    const singleManifest=readRedditOAuthNativeManifest(bytes,digest,new Date('2026-12-30T00:00:00Z'));
    const attempt=`20261227T010207Z-${String(caseNo).padStart(8,'0')}-3333-3333-3333-333333333333`;
    expect((await admin.query('SELECT social_monitor_oauth_receipt.register_admission($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS status',
      [attempt,digest,part.key,plan.planSha256,scope.tenantId,scope.workspaceId,scope.interestId,scope.sourceBindingId,plan.day,plan.selectedIds.map(id=>'reddit:'+id)])).rows[0].status).toBe('registered');
    await admin.query(`ALTER ROLE social_monitor_collection_v2 LOGIN VALID UNTIL '${new Date(Date.now()+10*60_000).toISOString()}'`);
    const connection=await getWriter();
    let calls=0;
    const guarded=caseNo===0?{ $transaction:async (...args:unknown[])=>{calls++;
      await Reflect.apply(connection.$transaction,connection,args);throw new Error('synthetic single-item acknowledgement lost after COMMIT');
    }} as unknown as typeof connection:connection;
    const write=()=>writeRedditOAuthPreparedWithReceipt({plan,manifest:singleManifest,configBytes:config,attemptId:attempt,connection:guarded,
      ids:{generate:randomUUID},clock:new FixedClock(new Date('2026-12-30T00:00:00Z'))});
    if(caseNo===0){await expect(write()).rejects.toThrow('synthetic single-item acknowledgement lost after COMMIT');expect(calls).toBe(1);}
    else expect(await write()).toMatchObject({selected:2,alreadyPresent:1,inserted:0,repaired:1,projected:1});
    await closeWriter();
    await admin.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
    await admin.query('SELECT social_monitor_oauth_receipt.close_admission($1)',[attempt]);
    const receipt=(await admin.query('SELECT selected,already_present,inserted,repaired,projected,baseline FROM social_monitor_oauth_receipt.commits WHERE attempt_id=$1',[attempt])).rows[0];
    expect(receipt).toEqual(caseNo===0?{selected:1,already_present:1,inserted:0,repaired:0,projected:0,baseline:0}:
      {selected:2,already_present:1,inserted:0,repaired:1,projected:1,baseline:1});
    const seal=(await admin.query('SELECT social_monitor_oauth_receipt.seal_completion($1,$2,$3,$4) AS seal',[attempt,digest,part.key,plan.planSha256])).rows[0].seal;
    expect((await admin.query('SELECT social_monitor_oauth_receipt.verify_completion($1,$2,$3,$4,$5) AS ok',[attempt,digest,part.key,plan.planSha256,seal])).rows[0].ok).toBe(true);
  }
  expect(await counts()).toEqual({sources:6470,feeds:6470});
  expect(await cursor()).toEqual(before);
  const reader = new Pool({ connectionString: writerUrl, max: 1 });
  await admin.query(`ALTER ROLE social_monitor_collection_v2 LOGIN VALID UNTIL '${new Date(Date.now()+10*60_000).toISOString()}'`);
  try {const client=await reader.connect(); try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true)",[scope.tenantId,scope.workspaceId]);
    const read="SELECT (SELECT count(*)::int FROM source_items WHERE provider_item_id LIKE 'reddit:t3_bd%') AS sources,(SELECT count(*)::int FROM feed_items WHERE canonical_url LIKE '%/comments/bd%') AS feeds";
    expect((await client.query(read)).rows[0]).toEqual({sources:6470,feeds:6470});
    await client.query("SELECT set_config('social_monitor.workspace_id',$1,true)",['00000000-0000-7000-8000-000000000099']);
    expect((await client.query(read)).rows[0]).toEqual({sources:0,feeds:0});
    await client.query('ROLLBACK');
  } finally {client.release();}} finally {await reader.end();}
  await admin.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
  await admin.query('UPDATE source_bindings SET config=$1::jsonb WHERE id=$2',[JSON.stringify(originalConfig),scope.sourceBindingId]);
  // Remove only this fixture's rows so the enclosing guard test retains its baseline.
  await admin.query('ALTER TABLE feed_items DISABLE TRIGGER social_monitor_current_source_rows');
  await admin.query('ALTER TABLE source_items DISABLE TRIGGER social_monitor_current_source_rows');
  try {
    await admin.query("DELETE FROM feed_signal_baseline_samples WHERE feed_item_id IN (SELECT id FROM feed_items WHERE canonical_url LIKE '%/comments/bd%')");
    await admin.query("DELETE FROM feed_items WHERE canonical_url LIKE '%/comments/bd%'");
    await admin.query("DELETE FROM source_items WHERE provider_item_id LIKE 'reddit:t3_bd%'");
  } finally {
    await admin.query('ALTER TABLE feed_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows');
    await admin.query('ALTER TABLE source_items ENABLE ALWAYS TRIGGER social_monitor_current_source_rows');
  }
}
