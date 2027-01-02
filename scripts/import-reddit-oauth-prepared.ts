/** Candidate: fixed native claim and transactional receipt are required for writes. */
import { lstat, realpath, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { CryptoIdGenerator, SystemClock } from '@social-monitor/shared-kernel';
import { PrismaIngestionWorkerConnection } from '../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { finiteRssDatabaseUrl } from './import-rss-sep24-verified';
import { writeRedditOAuthPreparedWithReceipt } from './lib/reddit-oauth-native-writer';
import { openRedditArchivePrivateDirectory, readRedditArchivePrivateFile } from './import-reddit-archive-missing';
import { planRedditOAuthPrepared, type RedditOAuthPreparedPlan } from './lib/reddit-oauth-prepared-plan';
import { readRedditOAuthNativeManifest, validateRedditOAuthNativeClaim, type RedditOAuthNativeManifest } from './lib/reddit-oauth-native-manifest';

const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
function need(ok:unknown):asserts ok{if(!ok)throw new Error('OAuth prepared native verification refused');}
const INPUT='/input-source/reddit-oauth', CLAIM='/run/social-monitor';
const LEDGER='/var/lib/platform/social-monitor/collection/reddit-oauth-qualified-journals';

type HeldDirectory=Readonly<{path:string;handle:FileHandle;dev:number;ino:number}>;
async function hold(path:string):Promise<HeldDirectory>{
  const handle=await openRedditArchivePrivateDirectory(path,0);
  const state=await handle.stat();return {path,handle,dev:state.dev,ino:state.ino};
}
async function unchanged(dir:HeldDirectory):Promise<void>{
  const now=await lstat(dir.path);need(now.isDirectory()&&!now.isSymbolicLink()&&now.uid===0&&
    (now.mode&0o7777)===0o700&&now.dev===dir.dev&&now.ino===dir.ino&&await realpath(dir.path)===dir.path);
}
async function read(dir:HeldDirectory,name:string,limit:number):Promise<Buffer>{
  await unchanged(dir);const bytes=await readRedditArchivePrivateFile(dir.handle,name,0,limit);await unchanged(dir);return bytes;
}

/** Exact manifest/claim/ledger custody. Caller still must perform native host admission and reconciliation. */
export async function verifyRedditOAuthNativeInputs(params:{manifestSha256:string;partitionKey:string;attemptId:string;claimSha256:string}):Promise<Readonly<{plan:RedditOAuthPreparedPlan;manifest:RedditOAuthNativeManifest;configBytes:Buffer}>>{
  need(/^[a-f0-9]{64}$/.test(params.partitionKey));
  const dirs:HeldDirectory[]=[];
  try{
    const input=await hold(INPUT);dirs.push(input);
    const manifest=readRedditOAuthNativeManifest(await read(input,'manifest.json',4*1024*1024),params.manifestSha256,new Date());
    const matches=manifest.partitions.filter(p=>p.key===params.partitionKey);need(matches.length===1);
    const partition=matches[0]!;
    const claim=await hold(CLAIM);dirs.push(claim);
    validateRedditOAuthNativeClaim(await read(claim,'reddit-oauth-import-claim.json',8192),params.claimSha256,params.manifestSha256,partition,params.attemptId);
    const ledger=await hold(LEDGER);dirs.push(ledger);
    const pin=await read(ledger,`dataset-${manifest.datasetSha256}.manifest-pin`,128);
    need(pin.toString('utf8')===params.manifestSha256+'\n');
    const nativeClaim=await read(ledger,`${partition.key}.native-claim`,512);
    need(nativeClaim.toString('utf8')===`id=${params.attemptId} plan_sha256=${partition.planSha256} manifest_sha256=${params.manifestSha256}\n`);
    const dataset=await read(input,'dataset.json',32*1024*1024),eligibilityManifest=await read(input,'eligibility-manifest.json',1024*1024);
    const overrides=await read(input,'body-overrides.json',1024*1024);
    const configBytes=await read(input,'binding-config.json',256*1024);
    need(sha(configBytes)===manifest.bindingConfigSha256);
    need(sha(dataset)===manifest.datasetSha256&&sha(eligibilityManifest)===manifest.eligibilityManifestSha256&&sha(overrides)===manifest.overridesSha256);
    const eligibility=await hold(`${INPUT}/eligibility`);dirs.push(eligibility);
    const batches=new Map<number,Buffer>();
    for(const index of partition.eligibilityBatchIndexes)batches.set(index,await read(eligibility,`batch-${String(index).padStart(3,'0')}.json`,4*1024*1024));
    const plan=planRedditOAuthPrepared({dataset,datasetSha256:manifest.datasetSha256,eligibilityManifest,
      eligibilityManifestSha256:manifest.eligibilityManifestSha256,eligibilityBatches:batches,overrides,
      overridesSha256:manifest.overridesSha256,scope:manifest.scope,day:partition.day,selectedIds:partition.selectedIds});
    need(plan.planSha256===partition.planSha256);
    for(const dir of dirs)await unchanged(dir);
    return {plan,manifest,configBytes};
  }finally{for(const dir of dirs.reverse())await dir.handle.close();}
}

async function main(){
  const args=process.argv.slice(2);
  need(process.platform==='linux'&&process.getuid?.()===0&&args.length===5&&
    (args[0]==='--verify-native-claim'||args[0]==='--native-write'));
  const verified=await verifyRedditOAuthNativeInputs({manifestSha256:args[1]!,partitionKey:args[2]!,attemptId:args[3]!,claimSha256:args[4]!});
  if(args[0]==='--verify-native-claim'){
    process.stdout.write(JSON.stringify({status:'VERIFIED_NO_WRITE',planSha256:verified.plan.planSha256,selectedCount:verified.plan.items.length})+'\n');return;
  }
  const connection=await PrismaIngestionWorkerConnection.createForProcess(finiteRssDatabaseUrl(process.env.DATABASE_URL??''),'daily-runner');
  try{
    const receipt=await writeRedditOAuthPreparedWithReceipt({...verified,attemptId:args[3]!,connection,ids:new CryptoIdGenerator(),clock:new SystemClock()});
    process.stdout.write(JSON.stringify(receipt)+'\n');
  }finally{await connection.close();}
}
if(require.main===module)void main().catch(()=>{process.stderr.write('OAuth prepared native verification refused; preserve claim and UNKNOWN\n');process.exitCode=1;});
