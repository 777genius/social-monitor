import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { SourceItem } from '@social-monitor/ingestion/domain';
import { sanitizeFetchedSourceItem } from '@social-monitor/ingestion/features/execute-scan/scan-source-sanitization';
import type { FetchedSourceItem, SourceQuery } from '@social-monitor/ingestion/ports';
import { tenantId, workspaceId, type Clock, type IdGenerator } from '@social-monitor/shared-kernel';
import type { PrismaIngestionWorkerConnection } from '../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import type { RedditOAuthPreparedPlan } from './reddit-oauth-prepared-plan';
import type { RedditOAuthNativeManifest } from './reddit-oauth-native-manifest';
import { redditOAuthPreparedFetcher } from './reddit-oauth-prepared-fetcher';
import { redditOAuthNativeAtomicProjection } from './reddit-oauth-native-guard';

function need(value:unknown):asserts value {if(!value)throw new Error('Reddit OAuth bounded writer refused');}
/** Only called after native input custody and durable claim. No scan, cursor, or service-record writes. */
export async function writeRedditOAuthPrepared(input:{plan:RedditOAuthPreparedPlan;manifest:RedditOAuthNativeManifest;
  configBytes:Buffer;attemptId:string;receiptRequired?:boolean;connection:Pick<PrismaIngestionWorkerConnection,'$transaction'>;ids:IdGenerator;clock:Clock}){
  const {plan,manifest,configBytes,attemptId,connection,ids,clock}=input;
  need(/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(attemptId));
  need(JSON.stringify(plan.scope)===JSON.stringify(manifest.scope)&&plan.datasetSha256===manifest.datasetSha256&&
    plan.eligibilityManifestSha256===manifest.eligibilityManifestSha256&&plan.overridesSha256===manifest.overridesSha256);
  const parts=manifest.partitions.filter(p=>p.planSha256===plan.planSha256&&p.day===plan.day&&
    JSON.stringify(p.selectedIds)===JSON.stringify(plan.selectedIds));need(parts.length===1);
  const config:unknown=JSON.parse(configBytes.toString('utf8'));
  need(config!==null&&typeof config==='object'&&!Array.isArray(config));
  const {mode,query}=config as Record<string,unknown>;
  need((mode==='search'||mode==='listing'||mode==='account_feed'||mode==='thread')&&typeof query==='string'&&query.length>0);
  const sourceQuery:SourceQuery={mode,query};
  const scope={...plan.scope,tenantId:tenantId(plan.scope.tenantId),workspaceId:workspaceId(plan.scope.workspaceId)};
  let selected:readonly FetchedSourceItem[]|undefined,interestQuery:string|undefined;
  let recordReceipt:((result:{selected:number;alreadyPresent:number;inserted:number;repaired:number;projected:number})=>Promise<void>)|undefined;
  const atomic=redditOAuthNativeAtomicProjection(connection,ids,manifest,configBytes,async(tx,interest)=>{
    const fetcher=redditOAuthPreparedFetcher(plan,tx as never);
    const fetched=await fetcher.fetch({...scope,scanJobId:attemptId,correlationId:attemptId,sourceQuery});
    need(fetched.nextCursor===undefined&&(fetched.conversationUnits?.length??0)===0);
    selected=fetched.items;interestQuery=interest;
    if(input.receiptRequired)recordReceipt=async result=>{
      await tx.$queryRawUnsafe('SELECT social_monitor_oauth_receipt.finish($1,$2,$3,$4,$5,$6,$7,$8)::text',
        attemptId,parts[0]!.key,plan.planSha256,result.selected,result.alreadyPresent,result.inserted,result.repaired,result.projected);
    };
  });
  return runWithTenantDatabaseAccess(scope,()=>atomic.run(async ports=>{
    need(selected!==undefined&&interestQuery!==undefined);
    const now=clock.now(),items=selected.map(item=>SourceItem.ingest({...sanitizeFetchedSourceItem(item),id:ids.generate(),
      tenantId:scope.tenantId,workspaceId:scope.workspaceId,sourceBindingId:scope.sourceBindingId,ingestedAt:now}));
    const saved=items.length===0?{inserted:0,contentUpdated:0,skippedDuplicates:0,items:[]}:
      await ports.sourceItems.saveBatch({...scope,items});
    need(saved.contentUpdated===0&&saved.items.length===items.length);
    const projected=saved.items.length===0?{projected:0}:await ports.feedProjection.project({...scope,
      snapshots:{interestQuerySnapshot:{interestId:scope.interestId,query:interestQuery},
        sourceBindingSnapshot:{sourceBindingId:scope.sourceBindingId,providerKey:'reddit',sourceQuery},
        workspaceScopeSnapshot:{tenantId:scope.tenantId,workspaceId:scope.workspaceId}},
      sourceItems:saved.items.map(item=>item.persistedItem)});
    need(projected.projected===saved.items.length);
    const result={planSha256:plan.planSha256,selected:plan.items.length,alreadyPresent:plan.items.length-items.length,
      inserted:saved.inserted,repaired:saved.skippedDuplicates,projected:projected.projected};
    if(input.receiptRequired){need(recordReceipt!==undefined);await recordReceipt(result);}
    return result;
  }));
}

/** Native path: the final receipt is written in the same transaction or all effects roll back. */
export function writeRedditOAuthPreparedWithReceipt(input:Omit<Parameters<typeof writeRedditOAuthPrepared>[0],'receiptRequired'>){
  return writeRedditOAuthPrepared({...input,receiptRequired:true});
}
