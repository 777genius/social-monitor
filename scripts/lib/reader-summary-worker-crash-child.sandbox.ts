import { AmqplibRabbitMqChannel, RabbitMqQueueCommandReader } from '@social-monitor/platform-queue/adapters/rabbitmq';
import { randomUUID,createHash } from 'node:crypto';
import { InMemoryMetricsRecorder } from '@social-monitor/platform-metrics';
import { WorkerRuntime } from '@social-monitor/platform-worker';
import { defaultPostgresRuntimePoolConfig } from '@social-monitor/platform-persistence';
import { SystemClock,tenantId,workspaceId } from '@social-monitor/shared-kernel';
import { ReaderSummaryJobPollingLoop } from '../../apps/intelligence-worker/src/reader-summary-job-polling-loop';
import { PrismaSummaryConnection } from '@social-monitor/summary/adapters/persistence/prisma/prisma-summary-connection';
import { PrismaReaderSummaryJobRepository } from '@social-monitor/summary/adapters/persistence/prisma/prisma-reader-summary-job.repository';
import { PrismaReaderSummaryV3Preflight } from '@social-monitor/summary/adapters/persistence/prisma/prisma-reader-summary-v3-preflight';
import { ExecuteReaderSummaryJobUseCase } from '@social-monitor/summary/features/execute-reader-summary-job/execute-reader-summary-job.use-case';
import { readerSummaryPromotionControl,NOOP_READER_SUMMARY_PROMOTION_METRICS } from '@social-monitor/summary/features/execute-reader-summary-job/reader-summary-promotion-control';
import { ExecuteReaderSummaryJobCommandHandler } from '@social-monitor/summary/interfaces/queue/execute-reader-summary-job-command.handler';
import { readerSummaryWorkspaceManifestSha256,type ReaderSummaryJob } from '@social-monitor/summary/domain';
const socket=process.env.TEST_READER_SUMMARY_PG_SOCKET,database=process.env.TEST_READER_SUMMARY_PG_DB,t=process.env.TEST_TENANT,w=process.env.TEST_WORKSPACE,id=process.env.TEST_JOB,interest=process.env.TEST_INTEREST;
if(!socket?.includes('TEST-reader-summary-')||!database?.startsWith('test_reader_summary_')||!t||!w||!id||!interest)throw Error('Synthetic child input required');
const url=`postgresql://test_summary_runtime:TEST-synthetic-only@localhost:5432/${database}?host=${socket}`;
async function main(){
 const db=await PrismaSummaryConnection.create(defaultPostgresRuntimePoolConfig(url,'daily-runner'));const jobs=new PrismaReaderSummaryJobRepository(db),clock=new SystemClock();
 const item={schemaVersion:'reader_summary_preparation_config.v1' as const,interestId:interest!,interestSha256:createHash('sha256').update('TEST-query').digest('hex'),rubricVersion:'TEST-rubric',rubricSha256:'b'.repeat(64),inputBuilderVersion:'TEST-input',modelConfigVersion:'TEST-model'};
 const config={schemaVersion:'reader_summary_preparation_config.v2' as const,interests:[item]};
 const source={configuration:async()=>({ok:true as const,config}),prepare:async(job:ReaderSummaryJob)=>{const snap=job.toSnapshot();const manifest={schemaVersion:'reader_summary_preparation_manifest.v2' as const,cutoffAt:snap.preparationCutoffAt!,periodKey:snap.period.periodKey,interests:[item],candidates:[]};return {ok:true as const,config,manifest,manifestSha256:readerSummaryWorkspaceManifestSha256(manifest)}},coverage:async()=>({status:'ready' as const})};
 const preflight=new PrismaReaderSummaryV3Preflight(db,jobs,source);const fakeProvider={build:async()=>{process.stdout.write('TEST_FAKE_PROVIDER_STARTED\n');return new Promise(()=>{})}};
 const usecase=new ExecuteReaderSummaryJobUseCase(jobs,{} as never,{} as never,{} as never,{} as never,{} as never,{generate:randomUUID},clock,readerSummaryPromotionControl(NOOP_READER_SUMMARY_PROMOTION_METRICS),undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,preflight,fakeProvider as never);
 const runtime=new WorkerRuntime({serviceName:'TEST-crash-child'});runtime.onModuleInit();const handler=new ExecuteReaderSummaryJobCommandHandler(usecase,new InMemoryMetricsRecorder(),runtime);
 setInterval(()=>{},10000);
 const queue=process.env.TEST_CRASH_QUEUE,amqp=process.env.TEST_READER_SUMMARY_AMQP_URL;
 if(!queue?.startsWith('TEST.crash.')||!amqp)throw Error('Synthetic Rabbit queue required');
 const channel=new AmqplibRabbitMqChannel({url:amqp});const reader=new RabbitMqQueueCommandReader(channel,{queue});
 for(;;){const [delivery]=await reader.drain({commandType:'reader_summary.job.execute',limit:1});if(delivery){const result=await handler.handle(delivery.command);await delivery.ack();if(process.env.TEST_REPLACEMENT==='1'){process.stdout.write('TEST_REDELIVERED_'+result.status+'\n');await new Promise<void>(resolve=>process.stdin.once('data',()=>resolve()));const poller=new ReaderSummaryJobPollingLoop(handler,jobs,{enabled:true,runOnStart:true,intervalMs:60000,limit:1,tenantId:tenantId(t!),workspaceId:workspaceId(w!)},undefined,clock);await poller.onModuleInit();await poller.onModuleDestroy();process.stdout.write('TEST_POLLED\n')}break}await new Promise(resolve=>setTimeout(resolve,100))}
 await channel.close();await db.close();process.exit(0);
}
main().catch(error=>{process.stderr.write(String(error)+'\n');process.exitCode=1});
