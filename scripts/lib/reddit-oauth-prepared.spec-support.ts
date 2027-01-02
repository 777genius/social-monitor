import { createHash } from 'node:crypto';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { XMissingScope } from './x-historical-missing-only';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const uuid=(n:number)=>`00000000-0000-7000-8000-${String(n).padStart(12,'0')}`;
export const preparedScope: XMissingScope={tenantId:tenantId(uuid(1)),workspaceId:workspaceId(uuid(2)),
  interestId:uuid(3),sourceBindingId:uuid(4),providerKey:'reddit'};
export function preparedFixture(names: readonly string[], scope: XMissingScope=preparedScope, edited?: string) {
  const posts=names.map(name=>({post:{name,id:name.slice(3),subreddit:'example',title:'Fixture title',selftext:'Fixture original',
    permalink:`/r/example/comments/${name.slice(3)}/fixture/`,created_utc:1797681600,score:5},sources:[]}));
  const dataset=Buffer.from(JSON.stringify({kind:'READ_ONLY_REDDIT_PREPARED_PARTIAL',coverage:'BEST_EFFORT_PARTIAL',posts}));
  const datasetSha256=sha(dataset), sorted=[...names].sort();
  const batches=new Map<number,Buffer>(), entries=[];
  for(let index=0;index<Math.ceil(sorted.length/100);index++){
    const ids=sorted.slice(index*100,index*100+100),idsSha256=sha(ids.join('\n')+'\n');
    const observations=ids.map(name=>({name,status:'CURRENT_ELIGIBLE',over18Explicit:true,over18Safe:true,removalExplicit:true,
      removalSafe:true,contentUsable:true,timestampMatches:true,subredditMatches:true,permalinkMatches:true,metricsValid:true,
      titleMatchesPrepared:true,bodyMatchesPrepared:name!==edited,observedTitleSha256:sha('Fixture title'),
      observedBodySha256:sha(name===edited?'Fixture edited':'Fixture original')}));
    const bytes=Buffer.from(JSON.stringify({kind:'REDDIT_CURRENT_ELIGIBILITY_OBSERVATION',datasetSha256,batchIndex:index,
      idsSha256,observedAt:'2026-12-30T10:00:00.000Z',observations}));batches.set(index,bytes);
    entries.push({index,idCount:ids.length,idsSha256,status:'complete',sha256:sha(bytes)});
  }
  const eligibilityManifest=Buffer.from(JSON.stringify({kind:'REDDIT_CURRENT_ELIGIBILITY_CHECKPOINT',datasetSha256,
    totalIds:names.length,batchSize:100,batches:entries}));
  const edit=edited===undefined?undefined:Buffer.from(JSON.stringify({kind:'REDDIT_CURRENT_BODY_RECHECK',datasetSha256,
    records:[{name:edited,status:'CURRENT_SAFE_EDIT_CONFIRMED',originalDatasetSha256:datasetSha256,
      originalBodySha256:sha('Fixture original'),currentBodySha256:sha('Fixture edited'),
      firstObservedAt:'2026-12-30T08:00:00.000Z',editedAt:'2026-12-30T08:30:00.000Z',observedAt:'2026-12-30T11:00:00.000Z',
      observedEligibility:{over18:false,removedByCategory:null},post:{name:edited,id:edited.slice(3),subreddit:'example',
        title:'Fixture title',selftext:'Fixture edited',permalink:`/r/example/comments/${edited.slice(3)}/fixture/`,createdUtc:1797681600}}]}));
  return {dataset,datasetSha256,eligibilityManifest,eligibilityManifestSha256:sha(eligibilityManifest),eligibilityBatches:batches,
    ...(edit?{overrides:edit,overridesSha256:sha(edit)}:{}),scope,day:'2026-12-19',selectedIds:names};
}
