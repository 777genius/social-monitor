import { createHash } from 'node:crypto';
import { isClosedUtcDay } from './reddit-oauth-utc-day';
import type { XMissingScope } from './x-historical-missing-only';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
function need(ok:unknown):asserts ok { if(!ok) throw new Error('OAuth native manifest refused'); }
const rec=(value:unknown):Record<string,unknown>=>{need(value!==null&&typeof value==='object'&&!Array.isArray(value));return value as Record<string,unknown>;};
const keys=(value:Record<string,unknown>,expected:readonly string[])=>Object.keys(value).sort().join(',')===[...expected].sort().join(',');
const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const postId=(value:unknown):value is string=>typeof value==='string'&&/^t3_[a-z0-9]{4,12}$/.test(value);

export type RedditOAuthNativePartition=Readonly<{key:string;day:string;selectedIds:readonly string[];
  eligibilityBatchIndexes:readonly number[];planSha256:string}>;
export type RedditOAuthNativeManifest=Readonly<{schemaVersion:1;mode:'reddit-oauth-prepared';datasetSha256:string;
  eligibilityManifestSha256:string;overridesSha256:string;scope:XMissingScope;bindingConfigSha256:string;
  scanPolicy:Readonly<{id:string;intervalSeconds:number;freshnessSeconds:number;retryBudget:number}>;
  partitions:readonly RedditOAuthNativePartition[]}>;

/** Stable identity; repartitioning does not authorize replay, which needs host admission. */
export function redditOAuthPartitionKey(datasetSha256:string,scope:XMissingScope,day:string,selectedIds:readonly string[]):string {
  return sha(JSON.stringify({kind:'reddit-oauth-prepared-partition.v1',datasetSha256,
    scope:{tenantId:scope.tenantId,workspaceId:scope.workspaceId,interestId:scope.interestId,
      sourceBindingId:scope.sourceBindingId,providerKey:scope.providerKey},day,selectedIds}));
}
export function readRedditOAuthNativeManifest(bytes:Buffer,expectedSha256:string, now:Date):RedditOAuthNativeManifest {
  need(bytes.length>0&&bytes.length<=4*1024*1024&&digest(expectedSha256)&&sha(bytes)===expectedSha256);
  const m=rec(JSON.parse(bytes.toString('utf8')));
  need(keys(m,['schemaVersion','mode','datasetSha256','eligibilityManifestSha256','overridesSha256','scope','bindingConfigSha256','scanPolicy','partitions'])&&
    m.schemaVersion===1&&m.mode==='reddit-oauth-prepared'&&digest(m.datasetSha256)&&digest(m.eligibilityManifestSha256)&&
    digest(m.overridesSha256)&&digest(m.bindingConfigSha256));
  const s=rec(m.scope);need(keys(s,['tenantId','workspaceId','interestId','sourceBindingId','providerKey'])&&
    uuid(s.tenantId)&&uuid(s.workspaceId)&&uuid(s.interestId)&&uuid(s.sourceBindingId)&&s.providerKey==='reddit');
  const scope:XMissingScope={tenantId:s.tenantId,workspaceId:s.workspaceId,interestId:s.interestId,sourceBindingId:s.sourceBindingId,providerKey:'reddit'};
  const policy=rec(m.scanPolicy);need(keys(policy,['id','intervalSeconds','freshnessSeconds','retryBudget'])&&uuid(policy.id)&&
    [policy.intervalSeconds,policy.freshnessSeconds].every(n=>typeof n==='number'&&Number.isInteger(n)&&n>0&&n<=31_536_000)&&
    typeof policy.retryBudget==='number'&&Number.isInteger(policy.retryBudget)&&policy.retryBudget>=0&&policy.retryBudget<=100);
  const scanPolicy={id:policy.id,intervalSeconds:policy.intervalSeconds as number,freshnessSeconds:policy.freshnessSeconds as number,retryBudget:policy.retryBudget};
  need(Array.isArray(m.partitions)&&m.partitions.length>0&&m.partitions.length<=10000);
  const ids=new Set<string>(),partitionKeys=new Set<string>();
  const partitions=m.partitions.map(value=>{
    const p=rec(value);need(keys(p,['key','day','selectedIds','eligibilityBatchIndexes','planSha256'])&&digest(p.key)&&
      typeof p.day==='string'&&isClosedUtcDay(p.day,now)&&digest(p.planSha256)&&
      Array.isArray(p.selectedIds)&&p.selectedIds.length>=1&&p.selectedIds.length<=100&&p.selectedIds.every(postId)&&
      Array.isArray(p.eligibilityBatchIndexes)&&p.eligibilityBatchIndexes.length>=1&&p.eligibilityBatchIndexes.length<=100&&
      p.eligibilityBatchIndexes.every(n=>typeof n==='number'&&Number.isInteger(n)&&n>=0&&n<100));
    const selectedIds=p.selectedIds as string[],indexes=p.eligibilityBatchIndexes as number[];
    need(selectedIds.every((id,i)=>i===0||selectedIds[i-1]!<id)&&indexes.every((n,i)=>i===0||indexes[i-1]!<n)&&
      p.key===redditOAuthPartitionKey(m.datasetSha256 as string,scope,p.day,selectedIds)&&!partitionKeys.has(p.key));
    partitionKeys.add(p.key);for(const id of selectedIds){need(!ids.has(id));ids.add(id);}
    need(ids.size<=10000);return {key:p.key,day:p.day,selectedIds,eligibilityBatchIndexes:indexes,planSha256:p.planSha256};
  });
  return {schemaVersion:1,mode:'reddit-oauth-prepared',datasetSha256:m.datasetSha256,eligibilityManifestSha256:m.eligibilityManifestSha256,
    overridesSha256:m.overridesSha256,scope,bindingConfigSha256:m.bindingConfigSha256,scanPolicy,partitions};
}

export function validateRedditOAuthNativeClaim(raw:Buffer,claimSha256:string,manifestSha256:string,
  partition:RedditOAuthNativePartition,attemptId:string):void {
  need(raw.length>0&&raw.length<=8192&&digest(claimSha256)&&sha(raw)===claimSha256&&digest(manifestSha256)&&
    /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(attemptId));
  const c=rec(JSON.parse(raw.toString('utf8')));
  need(keys(c,['schemaVersion','mode','attemptId','manifestSha256','partitionKey','planSha256'])&&
    c.schemaVersion===1&&c.mode==='reddit-oauth-prepared'&&c.attemptId===attemptId&&c.manifestSha256===manifestSha256&&
    c.partitionKey===partition.key&&c.planSha256===partition.planSha256);
}
