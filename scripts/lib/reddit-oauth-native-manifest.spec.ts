import { createHash } from 'node:crypto';
import { readRedditOAuthNativeManifest, redditOAuthPartitionKey, validateRedditOAuthNativeClaim } from './reddit-oauth-native-manifest';

const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const bytes=(value:unknown)=>Buffer.from(JSON.stringify(value));
const scope={tenantId:'11111111-1111-1111-1111-111111111111',workspaceId:'22222222-2222-2222-2222-222222222222',interestId:'33333333-3333-3333-3333-333333333333',sourceBindingId:'44444444-4444-4444-4444-444444444444',providerKey:'reddit'};
const datasetSha256='a'.repeat(64),planSha256='b'.repeat(64),attemptId='20261227T010203Z-11111111-1111-1111-1111-111111111111';
function fixture(){
  const selectedIds=['t3_abcd01','t3_abcd02'];
  const partition={key:redditOAuthPartitionKey(datasetSha256,scope,'2026-12-19',selectedIds),day:'2026-12-19',selectedIds,eligibilityBatchIndexes:[0],planSha256};
  return {schemaVersion:1,mode:'reddit-oauth-prepared',datasetSha256,eligibilityManifestSha256:'c'.repeat(64),overridesSha256:'d'.repeat(64),scope,bindingConfigSha256:'e'.repeat(64),scanPolicy:{id:scope.interestId,intervalSeconds:60,freshnessSeconds:60,retryBudget:1},partitions:[partition]};
}
function parse(value:unknown){const raw=bytes(value);return readRedditOAuthNativeManifest(raw,hash(raw),new Date('2026-12-30T00:00:00Z'));}

describe('native OAuth manifest and claim',()=>{
  it('accepts a pinned, bounded partition and its exact claim',()=>{
    const raw=bytes(fixture()),manifest=readRedditOAuthNativeManifest(raw,hash(raw),new Date('2026-12-30T00:00:00Z')),partition=manifest.partitions[0]!;
    const claim=bytes({schemaVersion:1,mode:'reddit-oauth-prepared',attemptId,manifestSha256:hash(raw),partitionKey:partition.key,planSha256});
    expect(()=>validateRedditOAuthNativeClaim(claim,hash(claim),hash(raw),partition,attemptId)).not.toThrow();
    expect(()=>validateRedditOAuthNativeClaim(claim,hash(claim),'f'.repeat(64),partition,attemptId)).toThrow();
    expect(()=>validateRedditOAuthNativeClaim(claim,hash(claim),hash(raw),partition,attemptId.replace('010203','010204'))).toThrow();
    expect(()=>validateRedditOAuthNativeClaim(claim,'0'.repeat(64),hash(raw),partition,attemptId)).toThrow();
  });
  it('rejects unpinned input, duplicate IDs, invalid scope and changed partition',()=>{
    const m=fixture(),raw=bytes(m);
    expect(()=>readRedditOAuthNativeManifest(raw,'0'.repeat(64),new Date('2026-12-30T00:00:00Z'))).toThrow();
    expect(()=>parse({...m,scope:{...scope,providerKey:'x'}})).toThrow();
    expect(()=>parse({...m,partitions:[...m.partitions,m.partitions[0]]})).toThrow();
    expect(()=>parse({...m,partitions:[{...m.partitions[0],selectedIds:['t3_abcd02','t3_abcd01']}]})).toThrow();
    expect(()=>parse({...m,partitions:[{...m.partitions[0],day:'2026-12-30'}]})).toThrow();
    expect(()=>parse({...m,extra:true})).toThrow();
  });
});

it('validates canonical closed UTC days',()=>{
  const {isClosedUtcDay}=require('./reddit-oauth-utc-day') as typeof import('./reddit-oauth-utc-day');
  const now=new Date('2027-01-01T00:00:00Z');
  expect(isClosedUtcDay('2026-11-01',now)).toBe(true);
  expect(isClosedUtcDay('2027-01-01',now)).toBe(false);
  expect(isClosedUtcDay('2027-01-02',now)).toBe(false);
  expect(isClosedUtcDay('2026-02-30',now)).toBe(false);
});
