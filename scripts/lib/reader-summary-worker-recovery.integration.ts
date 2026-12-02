import { AmqplibRabbitMqChannel, RabbitMqQueuePublisher, RabbitMqQueueCommandReader } from '@social-monitor/platform-queue/adapters/rabbitmq';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { InMemoryMetricsRecorder } from '@social-monitor/platform-metrics';
import { WorkerRuntime } from '@social-monitor/platform-worker';
import { defaultPostgresRuntimePoolConfig,runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { SystemClock,tenantId,workspaceId } from '@social-monitor/shared-kernel';
import { PrismaSummaryConnection } from '@social-monitor/summary/adapters/persistence/prisma/prisma-summary-connection';
import { PrismaReaderSummaryJobRepository } from '@social-monitor/summary/adapters/persistence/prisma/prisma-reader-summary-job.repository';
import { ExecuteReaderSummaryJobUseCase } from '@social-monitor/summary/features/execute-reader-summary-job/execute-reader-summary-job.use-case';
import { readerSummaryPromotionControl,NOOP_READER_SUMMARY_PROMOTION_METRICS } from '@social-monitor/summary/features/execute-reader-summary-job/reader-summary-promotion-control';
import { ExecuteReaderSummaryJobCommandHandler } from '@social-monitor/summary/interfaces/queue/execute-reader-summary-job-command.handler';
import { ReaderSummaryJob,resolveReaderSummaryPeriod } from '@social-monitor/summary/domain';
import { makeReaderEvidenceSelection } from '@social-monitor/summary/test-fixtures/execute-reader-summary-job-promotion-fixtures';
import { withAcceptedFixtureHeadlines } from '@social-monitor/summary/test-fixtures/accepted-reader-headline';
const socket=process.env.TEST_READER_SUMMARY_PG_SOCKET;
if(!socket || !socket.includes('TEST-reader-summary-')) throw Error('Synthetic PostgreSQL socket required');
const database=process.env.TEST_READER_SUMMARY_PG_DB;
if(!database || !/^test_reader_summary_[a-z0-9_]+$/u.test(database)) throw Error('Synthetic PostgreSQL database required');
const url=`postgresql://test_summary_runtime:TEST-synthetic-only@localhost:5432/${database}?host=${socket}`;
test('legacy stale claim redelivery can invoke fake provider twice while first outcome is unknown',async()=>{
 const t=tenantId('12121212-2222-4222-8222-222222222222'),w=workspaceId('34343434-2222-4222-8222-222222222222'),id=randomUUID();
 const admin=new Client({host:socket,user:'postgres',password:'TEST-synthetic-only',database});await admin.connect();
 const db=await PrismaSummaryConnection.create(defaultPostgresRuntimePoolConfig(url,'daily-runner'));const jobs=new PrismaReaderSummaryJobRepository(db);const clock=new SystemClock();
 const requestedAt=clock.now();const period=resolveReaderSummaryPeriod({cadence:'custom',now:requestedAt,period:{startedAt:new Date('2026-11-30T22:00:00Z'),endedAt:new Date('2026-12-01T22:00:00Z'),timezone:'Europe/Kyiv'}});
 const job=ReaderSummaryJob.request({id,tenantId:t,workspaceId:w,scope:{type:'workspace'},period,idempotencyKey:'TEST-stale-'+id,requestedAt,selectionStrategy:'legacy_v2'});
 await runWithTenantDatabaseAccess({tenantId:t,workspaceId:w},()=>jobs.save(job));
 let entered!:()=>void;const enteredFirst=new Promise<void>(r=>{entered=r});let enteredAgain!:()=>void;const enteredSecond=new Promise<void>(r=>{enteredAgain=r});const rejectPending:Array<(reason:Error)=>void>=[];const running:Array<Promise<unknown>>=[];
 const model={route:()=>({provider:'TEST',model:'TEST',promptVersion:'TEST',schemaVersion:'reader_summary.artifact.v1'}),estimate:()=>({inputTokens:1,outputTokens:1,estimatedCostUsd:0}),generate:jest.fn(()=>{if(rejectPending.length===0)entered();else enteredAgain();return new Promise((_r,reject)=>rejectPending.push(reject))}),classifyError:()=>({kind:'unknown',retryable:false,message:'TEST unknown'}),validateRawProviderResponse:()=>({ok:true})};
 const selector={select:async()=>withAcceptedFixtureHeadlines(makeReaderEvidenceSelection(),{tenantId:t,workspaceId:w})};
 const usecase=new ExecuteReaderSummaryJobUseCase(jobs,{} as never,{findByScope:async()=>null} as never,selector as never,model as never,{} as never,{generate:randomUUID},clock,readerSummaryPromotionControl(NOOP_READER_SUMMARY_PROMOTION_METRICS));
 const runtime=new WorkerRuntime({serviceName:'TEST-worker'});runtime.onModuleInit();const handler=new ExecuteReaderSummaryJobCommandHandler(usecase,new InMemoryMetricsRecorder(),runtime);
 const command={commandId:id,commandType:'reader_summary.job.execute',schemaVersion:1,correlationId:'TEST',payload:{tenantId:t,workspaceId:w,readerSummaryJobId:id}};
 try{
 const first=handler.handle(command).catch(e=>e);running.push(first);await Promise.race([enteredFirst,first.then(error=>{throw error})]);
 await expect(handler.handle(command)).rejects.toMatchObject({code:'operation.conflict'});expect(model.generate).toHaveBeenCalledTimes(1);
 await admin.query("UPDATE reader_summary_jobs SET started_at=date_trunc('milliseconds',clock_timestamp()-interval '7 hours') WHERE id=$1::uuid",[id]);
 const second=handler.handle(command).catch(e=>e);running.push(second);await Promise.race([enteredSecond,second.then(error=>{throw error})]);expect(model.generate).toHaveBeenCalledTimes(2);
 rejectPending.forEach(reject=>reject(Error('TEST provider outcome unknown')));await Promise.all([first,second]);
 }finally{rejectPending.forEach(reject=>reject(Error('TEST cleanup')));await Promise.allSettled(running);await db.close();await admin.end()}
},30000);

test('V3 provider-start fence returns running on duplicate and marks stale unknown terminal without second fake provider call',async()=>{
 const {PrismaReaderSummaryV3Preflight}=await import('@social-monitor/summary/adapters/persistence/prisma/prisma-reader-summary-v3-preflight');
 const t=tenantId('12121212-3333-4333-8333-333333333333'),w=workspaceId('34343434-3333-4333-8333-333333333333'),id=randomUUID();
 const admin=new Client({host:socket,user:'postgres',password:'TEST-synthetic-only',database});await admin.connect();
 const db=await PrismaSummaryConnection.create(defaultPostgresRuntimePoolConfig(url,'daily-runner'));const jobs=new PrismaReaderSummaryJobRepository(db);const clock=new SystemClock();
 const requestedAt=clock.now();const period=resolveReaderSummaryPeriod({cadence:'daily',now:requestedAt,period:{startedAt:new Date('2026-11-30T22:00:00Z'),endedAt:new Date('2026-12-01T22:00:00Z'),timezone:'Europe/Kyiv'}});
 const job=ReaderSummaryJob.request({id,tenantId:t,workspaceId:w,scope:{type:'workspace'},period,idempotencyKey:'TEST-v3-'+id,requestedAt,selectionStrategy:'jev_primary_v3'});
 await runWithTenantDatabaseAccess({tenantId:t,workspaceId:w},()=>jobs.save(job));
 const manifest={schemaVersion:'reader_summary_preparation_manifest.v1',cutoffAt:'2026-12-02T12:00:00.000000Z',interestSha256:'1'.repeat(64),rubricSha256:'2'.repeat(64),inputBuilderVersion:'TEST',modelConfigVersion:'TEST',candidates:[]};
 await admin.query("UPDATE reader_summary_jobs SET status='RUNNING',started_at=date_trunc('milliseconds',clock_timestamp()),preparation_ready_at=clock_timestamp(),preparation_manifest=$2::jsonb,failure_reason='v3_pre_provider_claim' WHERE id=$1::uuid",[id,JSON.stringify(manifest)]);
 const realPreflight=new PrismaReaderSummaryV3Preflight(db,jobs,{} as never);
 let firstAdvance=true;const preflight={advance:async(params:{job:ReaderSummaryJob;requestedAt:Date;startedAt:Date})=>{if(firstAdvance){firstAdvance=false;return {kind:'claimed',job:params.job,manifest}}return realPreflight.advance(params)},markProviderStarted:realPreflight.markProviderStarted.bind(realPreflight)};
 let started!:()=>void;const entered=new Promise<void>(r=>{started=r});let rejectPending:((e:Error)=>void)|undefined;const running:Array<Promise<unknown>>=[];
 const provider={build:jest.fn(()=>{started();return new Promise((_resolve,reject)=>{rejectPending=reject})})};
 const usecase=new ExecuteReaderSummaryJobUseCase(jobs,{} as never,{} as never,{} as never,{} as never,{} as never,{generate:randomUUID},clock,readerSummaryPromotionControl(NOOP_READER_SUMMARY_PROMOTION_METRICS),undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,preflight as never,provider as never);
 const runtime=new WorkerRuntime({serviceName:'TEST-worker-v3'});runtime.onModuleInit();const handler=new ExecuteReaderSummaryJobCommandHandler(usecase,new InMemoryMetricsRecorder(),runtime);
 const command={commandId:id,commandType:'reader_summary.job.execute',schemaVersion:1,correlationId:'TEST',payload:{tenantId:t,workspaceId:w,readerSummaryJobId:id}};
 try{
 const first=handler.handle(command).catch(e=>e);running.push(first);await Promise.race([entered,first.then(error=>{throw error})]);
 const marker=await admin.query('SELECT failure_reason FROM reader_summary_jobs WHERE id=$1::uuid',[id]);expect(marker.rows[0].failure_reason).toBe('v3_provider_started');
 expect(await handler.handle(command)).toMatchObject({status:'running'});expect(provider.build).toHaveBeenCalledTimes(1);
 await admin.query("UPDATE reader_summary_jobs SET started_at=date_trunc('milliseconds',clock_timestamp()-interval '7 hours') WHERE id=$1::uuid",[id]);
 expect(await handler.handle(command)).toMatchObject({status:'failed'});expect(await handler.handle(command)).toMatchObject({status:'failed'});expect(provider.build).toHaveBeenCalledTimes(1);
 const state=await admin.query('SELECT status,failure_reason FROM reader_summary_jobs WHERE id=$1::uuid',[id]);expect(state.rows[0]).toMatchObject({status:'FAILED',failure_reason:'V3 execution outcome uncertain after provider invocation'});
 rejectPending?.(Error('TEST outcome unknown'));await first;
 }finally{rejectPending?.(Error('TEST cleanup'));await Promise.allSettled(running);await db.close();await admin.end()}
},30000);

test('real V3 initial preparation claim provider marker and stale recovery avoid fake-provider replay',async()=>{
 const {createHash}=await import('node:crypto');
 const {ReaderSummaryJobQueueDrainLoop}=await import('../../apps/intelligence-worker/src/reader-summary-job-queue-drain-loop');
 const {ReaderSummaryJobPollingLoop}=await import('../../apps/intelligence-worker/src/reader-summary-job-polling-loop');
 const {PrismaReaderSummaryV3Preflight}=await import('@social-monitor/summary/adapters/persistence/prisma/prisma-reader-summary-v3-preflight');
 const {readerSummaryWorkspaceManifestSha256}=await import('@social-monitor/summary/domain');
 const t=tenantId('12121212-5555-4555-8555-555555555555'),w=workspaceId('34343434-5555-4555-8555-555555555555'),interest='45454545-5555-4555-8555-555555555555',id=randomUUID();
 const admin=new Client({host:socket,user:'postgres',password:'TEST-synthetic-only',database});await admin.connect();
 const db=await PrismaSummaryConnection.create(defaultPostgresRuntimePoolConfig(url,'daily-runner'));const jobs=new PrismaReaderSummaryJobRepository(db);const clock=new SystemClock();
 await admin.query("INSERT INTO tenants(id,slug,name,updated_at) VALUES ($1,'TEST-v3-tenant2','TEST',clock_timestamp())",[t]);
 await admin.query("INSERT INTO workspaces(id,tenant_id,slug,name,updated_at) VALUES ($1,$2,'TEST-v3-workspace','TEST',clock_timestamp())",[w,t]);
 await admin.query("INSERT INTO interests(id,tenant_id,workspace_id,name,query,status,updated_at) VALUES ($1,$2,$3,'TEST-v3-interest','TEST-query','ENABLED',clock_timestamp())",[interest,t,w]);
 const requestedAt=clock.now();const period=resolveReaderSummaryPeriod({cadence:'daily',now:requestedAt,period:{startedAt:new Date('2026-11-30T22:00:00Z'),endedAt:new Date('2026-12-01T22:00:00Z'),timezone:'Europe/Kyiv'}});
 const job=ReaderSummaryJob.request({id,tenantId:t,workspaceId:w,scope:{type:'workspace'},period,idempotencyKey:'TEST-v3-real-'+id,requestedAt,selectionStrategy:'jev_primary_v3'});
 await runWithTenantDatabaseAccess({tenantId:t,workspaceId:w},()=>jobs.save(job));
 const item={schemaVersion:'reader_summary_preparation_config.v1' as const,interestId:interest,interestSha256:createHash('sha256').update('TEST-query').digest('hex'),rubricVersion:'TEST-rubric',rubricSha256:'b'.repeat(64),inputBuilderVersion:'TEST-input',modelConfigVersion:'TEST-model'};
 const config={schemaVersion:'reader_summary_preparation_config.v2' as const,interests:[item]};
 const source={configuration:jest.fn(async()=>({ok:true as const,config})),prepare:jest.fn(async(current:ReaderSummaryJob)=>{const snap=current.toSnapshot();const manifest={schemaVersion:'reader_summary_preparation_manifest.v2' as const,cutoffAt:snap.preparationCutoffAt!,periodKey:snap.period.periodKey,interests:[item],candidates:[]};return {ok:true as const,config,manifest,manifestSha256:readerSummaryWorkspaceManifestSha256(manifest)}}),coverage:jest.fn()};
 const preflight=new PrismaReaderSummaryV3Preflight(db,jobs,source);
 let started!:()=>void;const entered=new Promise<void>(r=>{started=r});let rejectPending:((e:Error)=>void)|undefined;const running:Array<Promise<unknown>>=[];
 const provider={build:jest.fn(()=>{started();return new Promise((_resolve,reject)=>{rejectPending=reject})})};
 const usecase=new ExecuteReaderSummaryJobUseCase(jobs,{} as never,{} as never,{} as never,{} as never,{} as never,{generate:randomUUID},clock,readerSummaryPromotionControl(NOOP_READER_SUMMARY_PROMOTION_METRICS),undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,preflight,provider as never);
 const runtime=new WorkerRuntime({serviceName:'TEST-worker-v3-real-claim'});runtime.onModuleInit();const handler=new ExecuteReaderSummaryJobCommandHandler(usecase,new InMemoryMetricsRecorder(),runtime);
 const command={commandId:id,commandType:'reader_summary.job.execute',schemaVersion:1,correlationId:'TEST',payload:{tenantId:t,workspaceId:w,readerSummaryJobId:id}};
 try{
 const first=handler.handle(command).catch(e=>e);running.push(first);await Promise.race([entered,first.then(error=>{throw error})]);
 const marker=await admin.query('SELECT status,failure_reason FROM reader_summary_jobs WHERE id=$1::uuid',[id]);expect(marker.rows[0]).toMatchObject({status:'RUNNING',failure_reason:'v3_provider_started'});expect(source.configuration).toHaveBeenCalledTimes(1);expect(source.prepare).toHaveBeenCalledTimes(1);
 const ack=jest.fn(async()=>undefined);const queue={drain:async()=>[{command,ack,nack:async()=>undefined,diagnostics:{redelivered:true,deadLetterCount:0}}]};
 const drain=new ReaderSummaryJobQueueDrainLoop(queue,handler,{enabled:true,runOnStart:true,intervalMs:60000,limit:1},new InMemoryMetricsRecorder(),clock);
 await drain.onModuleInit();await drain.onModuleDestroy();expect(ack).toHaveBeenCalledTimes(1);expect(provider.build).toHaveBeenCalledTimes(1);
 await admin.query("UPDATE reader_summary_jobs SET started_at=date_trunc('milliseconds',clock_timestamp()-interval '7 hours') WHERE id=$1::uuid",[id]);
 const poller=new ReaderSummaryJobPollingLoop(handler,jobs,{enabled:true,runOnStart:true,intervalMs:60000,limit:1,tenantId:t,workspaceId:w},undefined,clock);
 await poller.onModuleInit();await poller.onModuleDestroy();
 const final=await admin.query('SELECT status,failure_reason FROM reader_summary_jobs WHERE id=$1::uuid',[id]);expect(final.rows[0]).toMatchObject({status:'FAILED',failure_reason:'V3 execution outcome uncertain after provider invocation'});expect(provider.build).toHaveBeenCalledTimes(1);
 rejectPending?.(Error('TEST outcome unknown'));await first;
 }finally{rejectPending?.(Error('TEST cleanup'));await Promise.allSettled(running);await db.close();await admin.end()}
},30000);

test('Rabbit redelivers after SIGKILL to a replacement process whose poller handles stale V3 work',async()=>{
 const {spawn}=await import('node:child_process');
 const t=tenantId('12121212-7777-4777-8777-777777777777'),w=workspaceId('34343434-7777-4777-8777-777777777777'),interest='45454545-7777-4777-8777-777777777777',id=randomUUID();
 const admin=new Client({host:socket,user:'postgres',password:'TEST-synthetic-only',database});
 let db:PrismaSummaryConnection|undefined;let channel:AmqplibRabbitMqChannel|undefined;const children:ReturnType<typeof spawn>[]=[];
 const stop=async(child:ReturnType<typeof spawn>)=>{if(child.exitCode===null&&child.signalCode===null){const done=new Promise<void>(resolve=>child.once('exit',()=>resolve()));child.kill('SIGKILL');await done}};
 try{
 await admin.connect();db=await PrismaSummaryConnection.create(defaultPostgresRuntimePoolConfig(url,'daily-runner'));const jobs=new PrismaReaderSummaryJobRepository(db),clock=new SystemClock();
 await admin.query("INSERT INTO tenants(id,slug,name,updated_at) VALUES ($1,'TEST-kill-tenant','TEST',clock_timestamp())",[t]);
 await admin.query("INSERT INTO workspaces(id,tenant_id,slug,name,updated_at) VALUES ($1,$2,'TEST-kill-workspace','TEST',clock_timestamp())",[w,t]);
 await admin.query("INSERT INTO interests(id,tenant_id,workspace_id,name,query,status,updated_at) VALUES ($1,$2,$3,'TEST-kill-interest','TEST-query','ENABLED',clock_timestamp())",[interest,t,w]);
 const requestedAt=clock.now(),period=resolveReaderSummaryPeriod({cadence:'daily',now:requestedAt,period:{startedAt:new Date('2026-11-30T22:00:00Z'),endedAt:new Date('2026-12-01T22:00:00Z'),timezone:'Europe/Kyiv'}});
 await runWithTenantDatabaseAccess({tenantId:t,workspaceId:w},()=>jobs.save(ReaderSummaryJob.request({id,tenantId:t,workspaceId:w,scope:{type:'workspace'},period,idempotencyKey:'TEST-kill-'+id,requestedAt,selectionStrategy:'jev_primary_v3'})));
 const queue='TEST.crash.'+id;channel=new AmqplibRabbitMqChannel({url:process.env.TEST_READER_SUMMARY_AMQP_URL ?? ''});
 const publisher=new RabbitMqQueuePublisher(channel,{exchange:'TEST.crash.commands',exchangeType:'direct',durable:true,persistent:true,routes:{'reader_summary.job.execute':{queue,routingKey:'reader_summary.job.execute',durable:true}}},clock);
 await publisher.publish({commandId:id,commandType:'reader_summary.job.execute',schemaVersion:1,correlationId:'TEST',payload:{tenantId:t,workspaceId:w,readerSummaryJobId:id}});
 const start=(replacement:boolean)=>{const child=spawn(process.execPath,['-r','ts-node/register/transpile-only','-r','tsconfig-paths/register','scripts/lib/reader-summary-worker-crash-child.sandbox.ts'],{env:{...process.env,TEST_TENANT:t,TEST_WORKSPACE:w,TEST_INTEREST:interest,TEST_JOB:id,TEST_CRASH_QUEUE:queue,TEST_REPLACEMENT:replacement?'1':'0',TS_NODE_PROJECT:'tsconfig.build.json'},stdio:['pipe','pipe','pipe']});children.push(child);return child};
 const waitFor=(child:ReturnType<typeof spawn>,marker:string)=>new Promise<void>((resolve,reject)=>{let output='',errors='';const timeout=setTimeout(()=>finish(Error('TEST child timeout '+marker+': '+output+errors)),15000);const finish=(error?:Error)=>{clearTimeout(timeout);child.stdout?.off('data',out);child.stderr?.off('data',err);child.off('exit',exited);error?reject(error):resolve()};const out=(data:Buffer)=>{output+=data.toString();if(output.includes('TEST_FAKE_PROVIDER_STARTED')&&marker!=='TEST_FAKE_PROVIDER_STARTED')finish(Error('TEST provider replay'));else if(output.includes(marker))finish()};const err=(data:Buffer)=>{errors+=data.toString()};const exited=()=>finish(Error('TEST child exited: '+output+errors));child.stdout?.on('data',out);child.stderr?.on('data',err);child.once('exit',exited)});
 const first=start(false);await waitFor(first,'TEST_FAKE_PROVIDER_STARTED');await stop(first);expect(first.signalCode).toBe('SIGKILL');
 const state=await admin.query('SELECT status,failure_reason FROM reader_summary_jobs WHERE id=$1::uuid',[id]);expect(state.rows[0]).toMatchObject({status:'RUNNING',failure_reason:'v3_provider_started'});
 const replacement=start(true);await waitFor(replacement,'TEST_REDELIVERED_running');
 await admin.query("UPDATE reader_summary_jobs SET started_at=date_trunc('milliseconds',clock_timestamp()-interval '7 hours') WHERE id=$1::uuid",[id]);
 const polled=waitFor(replacement,'TEST_POLLED');replacement.stdin?.write('poll\n');await polled;
 const final=await admin.query('SELECT status,failure_reason FROM reader_summary_jobs WHERE id=$1::uuid',[id]);expect(final.rows[0]).toMatchObject({status:'FAILED',failure_reason:'V3 execution outcome uncertain after provider invocation'});
 }finally{for(const child of children)await stop(child);await channel?.close();await db?.close();await admin.end()}
},30000);
