import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { createHash } from 'node:crypto';
import { planRedditOAuthPrepared } from './reddit-oauth-prepared-plan';
import { redditOAuthPreparedFetcher } from './reddit-oauth-prepared-fetcher';
import { preparedFixture, preparedScope } from './reddit-oauth-prepared.spec-support';

it('pins OAuth evidence, uses separately verified edited content, and never attributes it to an archive', () => {
  const input=preparedFixture(['t3_abcd01','t3_abcd02'],preparedScope,'t3_abcd02');
  const plan=planRedditOAuthPrepared(input);
  expect(plan.items.map(item=>item.body)).toEqual(['Fixture original','Fixture edited']);
  expect(plan.items[0]?.metadata).toMatchObject({redditOAuthObservation:{historicalEligibility:'UNKNOWN',coverage:'BEST_EFFORT_PARTIAL'}});
  expect(plan.items[1]?.metadata).toMatchObject({redditOAuthObservation:{contentObservedAt:'2026-12-30T11:00:00.000Z',bodyRecheckSha256:input.overridesSha256}});
  expect(JSON.stringify(plan.items)).not.toContain('arctic');
  expect(()=>planRedditOAuthPrepared({...input,overrides:undefined,overridesSha256:undefined})).toThrow();
  expect(()=>planRedditOAuthPrepared({...input,dataset:Buffer.from('{}')})).toThrow();
  expect(()=>planRedditOAuthPrepared({...input,day:'2026-12-20'})).toThrow();
  expect(()=>planRedditOAuthPrepared({...input,selectedIds:['t3_abcd01','t3_abcd01']})).toThrow();
  expect(()=>planRedditOAuthPrepared({...input,eligibilityBatches:new Map()})).toThrow();
  expect(()=>planRedditOAuthPrepared({...input,overrides:Buffer.from('{}')})).toThrow();
});

it('uses the existing missing-only lookup, requires exact binding and refuses plan changes', async () => {
  const plan=planRedditOAuthPrepared(preparedFixture(['t3_abcd01','t3_abcd02']));
  const query=jest.fn(async()=>[{external_id:'reddit:t3_abcd01',exact_present:true,conflicting_feed:false,mismatched_existing:false},
    {external_id:'reddit:t3_abcd02',exact_present:false,conflicting_feed:false,mismatched_existing:false}]);
  const fetcher=redditOAuthPreparedFetcher(plan,{$queryRaw:query} as never);
  const command={...preparedScope,tenantId:tenantId(preparedScope.tenantId),workspaceId:workspaceId(preparedScope.workspaceId),scanJobId:'fixture',correlationId:'fixture',sourceQuery:{mode:'search' as const,query:'fixture'}};
  expect((await fetcher.fetch(command)).items.map(item=>item.externalId)).toEqual(['reddit:t3_abcd02']);
  await expect(fetcher.fetch({...command,sourceBindingId:'00000000-0000-7000-8000-000000000099'})).rejects.toThrow();
  expect(()=>redditOAuthPreparedFetcher({...plan,day:'2026-12-20'},{$queryRaw:query} as never)).toThrow();
});

it('refuses semantically invalid eligibility even when batch and manifest hashes are recomputed', () => {
  const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
  for (const change of [
    (o:Record<string,unknown>)=>{o.status='UNKNOWN_OMITTED';},
    (o:Record<string,unknown>)=>{o.removalExplicit=false;},
    (o:Record<string,unknown>)=>{delete o.bodyMatchesPrepared;},
    (o:Record<string,unknown>)=>{o.timestampMatches=false;},
  ]) {
    const input=preparedFixture(['t3_abcd01']);
    const batch=JSON.parse(input.eligibilityBatches.get(0)!.toString());change(batch.observations[0]);
    const bytes=Buffer.from(JSON.stringify(batch)),manifest=JSON.parse(input.eligibilityManifest.toString());
    manifest.batches[0].sha256=sha(bytes);const manifestBytes=Buffer.from(JSON.stringify(manifest));
    expect(()=>planRedditOAuthPrepared({...input,eligibilityBatches:new Map([[0,bytes]]),
      eligibilityManifest:manifestBytes,eligibilityManifestSha256:sha(manifestBytes)})).toThrow();
  }
});
