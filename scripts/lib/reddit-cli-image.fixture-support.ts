/** Disposable PostgreSQL 18 and synthetic fixed-path CLI fixture, not a host operator. */
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Pool } from 'pg';
import { preparedFixture, preparedScope } from './reddit-oauth-prepared.spec-support';
import { planRedditOAuthPrepared } from './reddit-oauth-prepared-plan';
import { redditOAuthPartitionKey } from './reddit-oauth-native-manifest';

const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
const file=(path:string,data:Buffer|string)=>writeFileSync(path,data,{mode:0o600,flag:'wx'});
export async function proveImageCli(pool:Pool, writerUrl:string, closeWriter:()=>Promise<void>) {
  const fixture=preparedFixture(['t3_cli001'],preparedScope,'t3_cli001');
  const plan=planRedditOAuthPrepared(fixture), config=Buffer.from('{"mode":"search","query":"fixture"}');
  const partition={key:redditOAuthPartitionKey(plan.datasetSha256,preparedScope,plan.day,plan.selectedIds),
    day:plan.day,selectedIds:plan.selectedIds,eligibilityBatchIndexes:[0],planSha256:plan.planSha256};
  const manifest=Buffer.from(JSON.stringify({schemaVersion:1,mode:'reddit-oauth-prepared',scope:preparedScope,
    datasetSha256:fixture.datasetSha256,eligibilityManifestSha256:fixture.eligibilityManifestSha256,
    overridesSha256:fixture.overridesSha256,bindingConfigSha256:hash(config),
    scanPolicy:{id:'00000000-0000-7000-8000-000000000005',intervalSeconds:60,freshnessSeconds:120,retryBudget:2},partitions:[partition]}));
  const manifestSha=hash(manifest),attempt='20261227T010209Z-77777777-7777-7777-7777-777777777777';
  const claim=Buffer.from(JSON.stringify({schemaVersion:1,mode:'reddit-oauth-prepared',attemptId:attempt,
    manifestSha256:manifestSha,partitionKey:partition.key,planSha256:plan.planSha256}));
  const root=mkdtempSync(join(tmpdir(),'TEST-reddit-image-cli-'));
  const input=join(root,'input'),claims=join(root,'claims'),ledger=join(root,'ledger');
  for(const dir of [input,claims,ledger,join(input,'eligibility')]) mkdirSync(dir,{mode:0o700});
  try {
    file(join(input,'manifest.json'),manifest);file(join(input,'dataset.json'),fixture.dataset);
    file(join(input,'eligibility-manifest.json'),fixture.eligibilityManifest);
    file(join(input,'body-overrides.json'),fixture.overrides!);file(join(input,'binding-config.json'),config);
    file(join(input,'eligibility','batch-000.json'),fixture.eligibilityBatches.get(0)!);
    file(join(claims,'reddit-oauth-import-claim.json'),claim);
    file(join(ledger,`dataset-${fixture.datasetSha256}.manifest-pin`),manifestSha+'\n');
    file(join(ledger,`${partition.key}.native-claim`),`id=${attempt} plan_sha256=${plan.planSha256} manifest_sha256=${manifestSha}\n`);
    await closeWriter();
    await pool.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
    const admitted=await pool.query('SELECT social_monitor_oauth_receipt.register_admission($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS status',
      [attempt,manifestSha,partition.key,plan.planSha256,preparedScope.tenantId,preparedScope.workspaceId,
        preparedScope.interestId,preparedScope.sourceBindingId,plan.day,plan.selectedIds.map(id=>'reddit:'+id)]);
    expect(admitted.rows[0].status).toBe('registered');
    await pool.query(`ALTER ROLE social_monitor_collection_v2 LOGIN VALID UNTIL '${new Date(Date.now()+10*60_000).toISOString()}'`);
    const name='TEST-reddit-prepared-image-cli';
    try {
      const result=spawnSync('docker',['run','--rm','--name',name,'--network','host','--read-only','--cap-drop','ALL',
        '--security-opt','no-new-privileges','--user','0:0','--env','DATABASE_URL',
        '--mount',`type=bind,src=${input},dst=/input-source/reddit-oauth,readonly`,
        '--mount',`type=bind,src=${claims},dst=/run/social-monitor,readonly`,
        '--mount',`type=bind,src=${ledger},dst=/var/lib/platform/social-monitor/collection/reddit-oauth-qualified-journals,readonly`,
        '--entrypoint','node','sha256:a2df8a9072c9bd4ae888e0132e82045fedaf0e66e7c2b34b57a900ff1b1ef92e',
        '/app/dist/scripts/import-reddit-oauth-prepared.js','--native-write',manifestSha,partition.key,attempt,hash(claim)],
        {env:{PATH:process.env.PATH??'/usr/bin:/bin',DATABASE_URL:writerUrl},encoding:'utf8',timeout:60000});
      if(result.status!==0)throw new Error(`CLI TEST refused status=${result.status} signal=${result.signal} stderr=${result.stderr.slice(0,500)}`);
      const observed=JSON.parse(result.stdout);
      expect(observed).toMatchObject({selected:1,inserted:1,repaired:0,projected:1,planSha256:plan.planSha256});
    } finally {spawnSync('docker',['rm','-f',name],{stdio:'ignore',timeout:10000});}
    await pool.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
    await pool.query('SELECT social_monitor_oauth_receipt.close_admission($1)',[attempt]);
    const evidence=await pool.query('SELECT selected,inserted,projected,baseline FROM social_monitor_oauth_receipt.commits WHERE attempt_id=$1',[attempt]);
    expect(evidence.rows).toEqual([{selected:1,inserted:1,projected:1,baseline:1}]);
    const visible=await pool.query("SELECT count(*)::int AS n FROM source_items s JOIN feed_items f ON f.source_item_id=s.id WHERE s.provider_item_id=$1 AND f.status='VISIBLE'",['reddit:t3_cli001']);
    expect(visible.rows[0].n).toBe(1);
    const seal=(await pool.query('SELECT social_monitor_oauth_receipt.seal_completion($1,$2,$3,$4) AS seal',[attempt,manifestSha,partition.key,plan.planSha256])).rows[0].seal;
    expect((await pool.query('SELECT social_monitor_oauth_receipt.verify_completion($1,$2,$3,$4,$5) AS ok',[attempt,manifestSha,partition.key,plan.planSha256,seal])).rows[0].ok).toBe(true);
    console.log('PASS exact image prepared CLI synthetic PG18 receipt and visible feed');
    return {attempt,key:partition.key,plan:plan.planSha256,manifest:manifestSha};
  } finally {rmSync(root,{recursive:true,force:true});}
}
