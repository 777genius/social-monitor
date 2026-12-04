import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { runWithTenantDatabaseAccess, defaultPostgresRuntimePoolConfig } from '@social-monitor/platform-persistence';
import { PrismaEventStoreConnection } from '@social-monitor/platform-events/adapters/prisma';
import { PrismaCommandOutboxStoreAdapter } from '@social-monitor/platform-queue/adapters/prisma';
import { CommandOutboxDispatcher } from '@social-monitor/platform-queue';
import { AmqplibRabbitMqChannel, RabbitMqQueuePublisher, RabbitMqQueueCommandReader } from '@social-monitor/platform-queue/adapters/rabbitmq';
import { CryptoIdGenerator, SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { summaryReaderSummaryProviders } from '@social-monitor/summary/interfaces/rest/summary-reader-summary.providers';
import { resolveSummaryRabbitMqJobQueueOptions } from '@social-monitor/summary/interfaces/rest/summary-provider-tokens';
import { RequestReaderSummaryUseCase } from '@social-monitor/summary/features/request-reader-summary/request-reader-summary.use-case';
import { commandRelayPublisher } from '../../apps/event-relay/src/command-relay-publisher';
const socket=process.env.TEST_READER_SUMMARY_PG_SOCKET;
if(!socket || !socket.includes('TEST-reader-summary-')) throw Error('Synthetic PostgreSQL socket required');
const database=process.env.TEST_READER_SUMMARY_PG_DB;
if(!database || !/^test_reader_summary_[a-z0-9_]+$/u.test(database)) throw Error('Synthetic PostgreSQL database required');
const connectionString=`postgresql://test_summary_runtime:password@localhost:5432/${database}?host=${socket}`;
const scope={tenantId:'efefefef-0000-4000-8000-000000000001',workspaceId:'efefefef-0000-4000-8000-000000000002'};
test('API provider creates command in outbox and actual relay reaches reader queue',async()=>{
 const env=process.env;env.DATABASE_URL=connectionString;env.POSTGRES_RUNTIME_PROCESS='daily-runner';env.POSTGRES_RUNTIME_POOL_MIN='0';env.POSTGRES_RUNTIME_POOL_MAX='2';env.RABBITMQ_READER_SUMMARY_QUEUE='TEST.reader-summary.execute';env.RABBITMQ_COMMAND_EXCHANGE='TEST.summary.commands';
 const provider=summaryReaderSummaryProviders.find(p=>typeof p==='object' && p!==null && 'provide' in p && p.provide===RequestReaderSummaryUseCase);
 if(provider===undefined || !('useFactory' in provider))throw Error('TEST missing provider');
 const factory=provider.useFactory;const request=await factory({}, {}, {}, {resolve:()=> 'jev_primary_v3'}, {postgres:defaultPostgresRuntimePoolConfig(connectionString,'daily-runner'),quotaPerHour:5});
 const channel=new AmqplibRabbitMqChannel({url:process.env.TEST_READER_SUMMARY_AMQP_URL ?? ''});
 const prisma=await PrismaEventStoreConnection.create(defaultPostgresRuntimePoolConfig(connectionString,'daily-runner'));const clock=new SystemClock();
 const summaryPublisher=new RabbitMqQueuePublisher(channel,resolveSummaryRabbitMqJobQueueOptions(env),clock);
 const monitoringPublisher=new RabbitMqQueuePublisher(channel,{exchange:'TEST.monitoring.commands',exchangeType:'direct',durable:true,persistent:true},clock);
 const dispatcher=new CommandOutboxDispatcher(new PrismaCommandOutboxStoreAdapter(prisma),commandRelayPublisher({monitoring:monitoringPublisher,delivery:monitoringPublisher,readerSummary:summaryPublisher}),new CryptoIdGenerator(),clock);
 const reader=new RabbitMqQueueCommandReader(channel,{queue:'TEST.reader-summary.execute'});
 const admin=new Client({host:socket,user:'postgres',password:'password',database});await admin.connect();
 try{
 const input={tenantId:tenantId(scope.tenantId),workspaceId:workspaceId(scope.workspaceId),scope:{type:'workspace' as const},cadence:'daily' as const,period:{startedAt:new Date('2026-11-30T22:00:00Z'),endedAt:new Date('2026-12-01T22:00:00Z'),timezone:'Europe/Kyiv'},idempotencyKey:'TEST-e2e-'+randomUUID(),correlationId:'TEST-correlation'};
 const created=await runWithTenantDatabaseAccess(scope,()=>request.execute(input));expect(created.ok).toBe(true);if(!created.ok)throw created.error;
 const waitForDispatch=async()=>{
  const deadline=Date.now()+5000;
  while(Date.now()<deadline){
   const result=await admin.query("SELECT status='PENDING' AND available_at<=clock_timestamp() AND (leased_until IS NULL OR leased_until<=clock_timestamp()) AS ready FROM outbox_events WHERE id=$1::uuid",[created.value.readerSummaryJobId]);
   if(result.rows[0]?.ready===true)return;
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw Error('TEST command did not become dispatchable');
 };
 const failingDispatcher=new CommandOutboxDispatcher(new PrismaCommandOutboxStoreAdapter(prisma),{publish:async()=>{throw Error('TEST broker unavailable')}},new CryptoIdGenerator(),clock,{retryBaseMs:1,retryMaxMs:1});
 const failed=await failingDispatcher.dispatchBatch(20);expect(failed).toMatchObject({published:0,retrying:1,failed:0});
 await waitForDispatch();
 const realStore=new PrismaCommandOutboxStoreAdapter(prisma);
 const crashStore={claimPending:realStore.claimPending.bind(realStore),renewClaims:realStore.renewClaims.bind(realStore),markFailed:realStore.markFailed.bind(realStore),markPublished:async()=>{throw Error('TEST lost DB mark after confirm')}};
 const crashDispatcher=new CommandOutboxDispatcher(crashStore,commandRelayPublisher({monitoring:monitoringPublisher,delivery:monitoringPublisher,readerSummary:summaryPublisher}),new CryptoIdGenerator(),clock,{leaseMs:1000});
 await expect(crashDispatcher.dispatchBatch(20)).rejects.toThrow('TEST lost DB mark after confirm');
 await waitForDispatch();
 const sent=await dispatcher.dispatchBatch(20);expect(sent.published).toBe(1);
 const deliveries=await reader.drain({commandType:'reader_summary.job.execute',limit:5});expect(deliveries).toHaveLength(2);
 for(const delivery of deliveries){expect(delivery.command).toMatchObject({commandType:'reader_summary.job.execute',payload:{...scope,readerSummaryJobId:created.value.readerSummaryJobId}});await delivery.ack();}
 expect(await reader.drain({commandType:'reader_summary.job.execute',limit:5})).toHaveLength(0);
 }finally{await channel.close();await prisma.close();await request.onApplicationShutdown();await admin.end()}
},30000);
