import { createHash } from 'node:crypto';
import { normalizePost } from '@social-monitor/ingestion/adapters/source/reddit/reddit-post-normalizer';
import type { FetchedSourceItem } from '@social-monitor/ingestion/ports';
import { isValidUtcDay } from './reddit-oauth-utc-day';
import type { XMissingScope } from './x-historical-missing-only';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function need(ok: unknown): asserts ok { if (!ok) throw new Error('Prepared Reddit evidence refused'); }
const object = (v: unknown): Record<string, unknown> => {
  need(v !== null && typeof v === 'object' && !Array.isArray(v)); return v as Record<string, unknown>;
};
const parse = (v: Buffer) => object(JSON.parse(v.toString('utf8')));
const validSha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const validId = (s: unknown): s is string => typeof s === 'string' && /^t3_[a-z0-9]{4,12}$/.test(s);

export type RedditOAuthPreparedPlan = Readonly<{
  scope: XMissingScope; day: string; datasetSha256: string; eligibilityManifestSha256: string;
  overridesSha256: string | null; selectedIds: readonly string[]; items: readonly FetchedSourceItem[];
  planSha256: string;
}>;

/** Pure preparation only: the caller must establish native custody, admission and replay protection. */
export function planRedditOAuthPrepared(input: {
  dataset: Buffer; datasetSha256: string; eligibilityManifest: Buffer; eligibilityManifestSha256: string;
  eligibilityBatches: ReadonlyMap<number, Buffer>; overrides?: Buffer; overridesSha256?: string;
  scope: XMissingScope; day: string; selectedIds: readonly string[];
}): RedditOAuthPreparedPlan {
  need(input.dataset.length > 0 && input.dataset.length <= 32*1024*1024 &&
    input.eligibilityManifest.length > 0 && input.eligibilityManifest.length <= 1024*1024 &&
    validSha(input.datasetSha256) && sha(input.dataset) === input.datasetSha256 &&
    validSha(input.eligibilityManifestSha256) && sha(input.eligibilityManifest) === input.eligibilityManifestSha256);
  need(input.scope.providerKey === 'reddit' && [input.scope.tenantId,input.scope.workspaceId,input.scope.interestId,input.scope.sourceBindingId]
    .every(value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)));
  need(isValidUtcDay(input.day) && input.selectedIds.length >= 1 && input.selectedIds.length <= 100 &&
    input.selectedIds.every(validId) && new Set(input.selectedIds).size === input.selectedIds.length);
  const data = parse(input.dataset), manifest = parse(input.eligibilityManifest);
  need(data.kind === 'READ_ONLY_REDDIT_PREPARED_PARTIAL' && data.coverage === 'BEST_EFFORT_PARTIAL' &&
    Array.isArray(data.posts) && data.posts.length > 0 && data.posts.length <= 10000 &&
    manifest.kind === 'REDDIT_CURRENT_ELIGIBILITY_CHECKPOINT' && manifest.datasetSha256 === input.datasetSha256 &&
    manifest.batchSize === 100 && manifest.totalIds === data.posts.length && Array.isArray(manifest.batches));
  const records = new Map<string, Record<string, unknown>>();
  for (const value of data.posts) {
    const row=object(value), post=object(row.post); need(validId(post.name) && !records.has(post.name)); records.set(post.name,post);
  }
  const allIds=[...records.keys()].sort(), observations=new Map<string,Record<string,unknown>>();
  need(manifest.batches.length === Math.ceil(allIds.length / 100));
  const required = new Set(input.selectedIds.map(id => Math.floor(allIds.indexOf(id) / 100)));
  need(!required.has(-1));
  for (const index of required) {
    const entry=object(manifest.batches[index]), bytes=input.eligibilityBatches.get(index), ids=allIds.slice(index*100,index*100+100);
    need(entry.index===index && entry.status==='complete' && validSha(entry.sha256) && bytes !== undefined &&
      bytes.length > 0 && bytes.length <= 4*1024*1024 && sha(bytes)===entry.sha256 &&
      entry.idCount===ids.length && entry.idsSha256===sha(ids.join('\n')+'\n'));
    const batch=parse(bytes);need(batch.kind==='REDDIT_CURRENT_ELIGIBILITY_OBSERVATION' && batch.datasetSha256===input.datasetSha256 &&
      batch.batchIndex===index && batch.idsSha256===entry.idsSha256 && Array.isArray(batch.observations) && batch.observations.length===ids.length &&
      typeof batch.observedAt==='string' && Number.isFinite(Date.parse(batch.observedAt)));
    const seen=new Set<string>();
    for (const v of batch.observations) { const obs=object(v); need(validId(obs.name) && ids.includes(obs.name) && !seen.has(obs.name));
      seen.add(obs.name); if (input.selectedIds.includes(obs.name)) observations.set(obs.name,{...obs, observedAt:batch.observedAt}); }
  }
  let overrideDoc: Record<string,unknown> | undefined;
  if (input.overrides !== undefined) {
    need(input.overrides.length > 0 && input.overrides.length <= 1024*1024 &&
      validSha(input.overridesSha256) && sha(input.overrides)===input.overridesSha256); overrideDoc=parse(input.overrides);
    need(overrideDoc.kind==='REDDIT_CURRENT_BODY_RECHECK' && overrideDoc.datasetSha256===input.datasetSha256 && Array.isArray(overrideDoc.records));
  } else need(input.overridesSha256===undefined);
  const selected=[...input.selectedIds].sort();
  const items=selected.map(id => {
    const post=records.get(id), obs=observations.get(id); need(post!==undefined && obs!==undefined && obs.status==='CURRENT_ELIGIBLE' &&
      ['over18Explicit','over18Safe','removalExplicit','removalSafe','contentUsable','timestampMatches','subredditMatches','permalinkMatches','metricsValid','titleMatchesPrepared']
        .every(key=>obs[key]===true) && typeof obs.observedAt==='string' && typeof obs.bodyMatchesPrepared==='boolean' &&
      validSha(obs.observedTitleSha256) && validSha(obs.observedBodySha256));
    need(typeof post.id==='string' && id===`t3_${post.id}` && typeof post.subreddit==='string' &&
      typeof post.title==='string' && typeof post.selftext==='string' && typeof post.created_utc==='number' && Number.isSafeInteger(post.created_utc) &&
      typeof post.permalink==='string' && typeof post.score==='number' && Number.isSafeInteger(post.score));
    const publishedAt=new Date(post.created_utc*1000);
    need(Number.isFinite(publishedAt.getTime()) && publishedAt.toISOString().slice(0,10)===input.day &&
      /^\/r\/[A-Za-z0-9_]+\/comments\/[a-z0-9]+(?:\/[^?#]*)?\/?$/.test(post.permalink) &&
      post.permalink.split('/')[4]===post.id && post.permalink.split('/')[2]?.toLowerCase()===post.subreddit.toLowerCase() &&
      sha(post.title)===obs.observedTitleSha256);
    let body=post.selftext, contentObservedAt=obs.observedAt;
    const bodyWasUpdated=obs.bodyMatchesPrepared !== true;
    if (bodyWasUpdated) {
      need(overrideDoc!==undefined && Array.isArray(overrideDoc.records));
      const matches=overrideDoc.records.filter((r: unknown)=>r!==null && typeof r==='object' && !Array.isArray(r) && (r as Record<string,unknown>).name===id); need(matches.length===1);
      const override=object(matches[0]), current=object(override.post), eligibility=object(override.observedEligibility);
      need(override.status==='CURRENT_SAFE_EDIT_CONFIRMED' && override.originalDatasetSha256===input.datasetSha256 &&
        override.originalBodySha256===sha(body) && typeof current.selftext==='string' && override.currentBodySha256===sha(current.selftext) &&
        override.currentBodySha256===obs.observedBodySha256 && current.name===id && current.id===post.id &&
        current.createdUtc===post.created_utc && current.permalink===post.permalink && current.title===post.title &&
        typeof current.subreddit==='string' && current.subreddit.toLowerCase()===post.subreddit.toLowerCase() &&
        eligibility.over18===false && eligibility.removedByCategory===null &&
        typeof override.firstObservedAt==='string' && typeof override.editedAt==='string' && typeof override.observedAt==='string' &&
        Number.isFinite(Date.parse(override.firstObservedAt)) && Number.isFinite(Date.parse(override.editedAt)) &&
        Number.isFinite(Date.parse(override.observedAt)) && Date.parse(override.firstObservedAt)<=Date.parse(override.editedAt) &&
        Date.parse(override.editedAt)<=Date.parse(override.observedAt) && Date.parse(obs.observedAt)<=Date.parse(override.observedAt));
      body=current.selftext; contentObservedAt=override.observedAt;
    } else need(sha(body)===obs.observedBodySha256);
    const normalized=normalizePost({id:post.id,name:id,subreddit:post.subreddit,title:post.title,selftext:body,
      permalink:post.permalink,createdUtc:post.created_utc,score:post.score},undefined);
    need(normalized.length===1);
    return {...normalized[0]!,metadata:{...normalized[0]!.metadata,redditOAuthObservation:{
      datasetSha256:input.datasetSha256,eligibilityManifestSha256:input.eligibilityManifestSha256,
      eligibilityObservedAt:obs.observedAt,contentObservedAt,coverage:'BEST_EFFORT_PARTIAL',historicalEligibility:'UNKNOWN',
      ...(bodyWasUpdated?{bodyRecheckSha256:input.overridesSha256!}:{} )}}};
  });
  const unsigned={scope:input.scope,day:input.day,datasetSha256:input.datasetSha256,
    eligibilityManifestSha256:input.eligibilityManifestSha256,overridesSha256:input.overridesSha256??null,selectedIds:selected,items};
  return {...unsigned,planSha256:sha(JSON.stringify(unsigned))};
}
