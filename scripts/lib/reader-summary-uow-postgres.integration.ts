import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { FixedClock } from '@social-monitor/shared-kernel';
import { defaultPostgresRuntimePoolConfig, runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
const socket=process.env.TEST_READER_SUMMARY_PG_SOCKET;
if(!socket || !socket.includes('TEST-reader-summary-')) throw Error('Synthetic PostgreSQL socket required');
const database=process.env.TEST_READER_SUMMARY_PG_DB;
if(!database || !/^test_reader_summary_[a-z0-9_]+$/u.test(database)) throw Error('Synthetic PostgreSQL database required');
const grant={start:'2026-11-30T22:00:00.000Z',end:'2026-12-01T22:00:00.000Z'};
const connectionString=`postgresql://test_summary_runtime:TEST-synthetic-only@localhost:5432/${database}?host=${socket}`;
const connect=async()=>{const c=new Client({host:socket,user:'postgres',password:'TEST-synthetic-only',database});await c.connect();return c};
test('typed UoW atomically persists ordinary request quota job and command outbox',async()=>{
 const {TransactionalReaderSummaryRequest}=await import('@social-monitor/summary/adapters/composition/transactional-reader-summary-request');
 const {PrismaReaderSummaryRequestUnitOfWork}=await import('@social-monitor/summary/adapters/composition/prisma-reader-summary-request-unit-of-work');
 const {RequestReaderSummaryUseCase}=await import('@social-monitor/summary/features/request-reader-summary/request-reader-summary.use-case');
 const {err,DomainError,tenantId,workspaceId}=await import('@social-monitor/shared-kernel');
 const t='dededede-dede-4ded-8ded-dededededede',w='efefefef-efef-4efe-8efe-efefefefefef';const admin=await connect();
 const clock=new FixedClock(new Date('2026-12-02T12:00:00Z'));const uow=await PrismaReaderSummaryRequestUnitOfWork.create(defaultPostgresRuntimePoolConfig(connectionString,'daily-runner'),clock,2);
 const input={tenantId:tenantId(t),workspaceId:workspaceId(w),scope:{type:'workspace' as const},cadence:'daily' as const,period:{startedAt:new Date(grant.start),endedAt:new Date(grant.end),timezone:'Europe/Kyiv'},idempotencyKey:'TEST-ordinary',correlationId:'TEST'};
 const req=(abort:boolean)=>runWithTenantDatabaseAccess({tenantId:t,workspaceId:w},()=>uow.execute(async s=>{const r=await new RequestReaderSummaryUseCase(s.jobs,s.queue,s.quota,{generate:randomUUID},clock).execute(input);return abort&&r.ok?err(new DomainError('operation.conflict','TEST rollback')):r}));
 try{
 expect(await req(true)).toMatchObject({ok:false});let rows=await admin.query('SELECT (SELECT count(*) FROM reader_summary_jobs WHERE tenant_id=$1::uuid) jobs,(SELECT count(*) FROM usage_quota_buckets WHERE tenant_id=$1::uuid) quota,(SELECT count(*) FROM outbox_events WHERE tenant_id=$1::uuid) outbox',[t]);expect(rows.rows[0]).toEqual({jobs:'0',quota:'0',outbox:'0'});
 const wrapper=new TransactionalReaderSummaryRequest(uow,{generate:randomUUID},clock,{resolve:()=> 'legacy_v2'});const submit=()=>runWithTenantDatabaseAccess({tenantId:t,workspaceId:w},()=>wrapper.execute(input));
 expect(await submit()).toMatchObject({ok:true,value:{created:true}});expect(await submit()).toMatchObject({ok:true,value:{created:false}});
 rows=await admin.query("SELECT (SELECT count(*) FROM reader_summary_jobs WHERE tenant_id=$1::uuid) jobs,(SELECT consumed FROM usage_quota_buckets WHERE tenant_id=$1::uuid) quota,(SELECT count(*) FROM outbox_events WHERE tenant_id=$1::uuid AND message_kind='COMMAND' AND event_type='reader_summary.job.execute') outbox",[t]);expect(rows.rows[0]).toEqual({jobs:'1',quota:1,outbox:'1'});
 }finally{await uow.close();await admin.end()}
},30000);

test('workspace outbox cap is atomic under contention and recovers after publication',async()=>{
 const {PrismaReaderSummaryRequestUnitOfWork}=await import('@social-monitor/summary/adapters/composition/prisma-reader-summary-request-unit-of-work');
 const {TransactionalReaderSummaryRequest}=await import('@social-monitor/summary/adapters/composition/transactional-reader-summary-request');
 const {tenantId,workspaceId}=await import('@social-monitor/shared-kernel');
 const t='dededede-1111-4111-8111-111111111111',w='efefefef-1111-4111-8111-111111111111';const admin=await connect();
 const clock=new FixedClock(new Date('2026-12-02T12:00:00Z'));const uow=await PrismaReaderSummaryRequestUnitOfWork.create(defaultPostgresRuntimePoolConfig(connectionString,'daily-runner'),clock,10,1);
 const wrapper=new TransactionalReaderSummaryRequest(uow,{generate:randomUUID},clock,{resolve:()=> 'legacy_v2'});
 const input={tenantId:tenantId(t),workspaceId:workspaceId(w),scope:{type:'workspace' as const},cadence:'daily' as const,period:{startedAt:new Date(grant.start),endedAt:new Date(grant.end),timezone:'Europe/Kyiv'},correlationId:'TEST'};
 const submit=(key:string)=>runWithTenantDatabaseAccess({tenantId:t,workspaceId:w},()=>wrapper.execute({...input,idempotencyKey:key}));
 try{
 const results=await Promise.all([submit('TEST-cap-a'),submit('TEST-cap-b')]);expect(results.filter(r=>r.ok)).toHaveLength(1);expect(results.filter(r=>!r.ok)).toHaveLength(1);
 let rows=await admin.query("SELECT (SELECT count(*) FROM outbox_events WHERE tenant_id=$1::uuid AND status='PENDING') pending,(SELECT count(*) FROM reader_summary_jobs WHERE tenant_id=$1::uuid) jobs,(SELECT consumed FROM usage_quota_buckets WHERE tenant_id=$1::uuid) quota",[t]);expect(rows.rows[0]).toEqual({pending:'1',jobs:'1',quota:1});
 await admin.query("UPDATE outbox_events SET status='PUBLISHED' WHERE tenant_id=$1::uuid",[t]);expect((await submit('TEST-cap-c')).ok).toBe(true);
 rows=await admin.query("SELECT (SELECT count(*) FROM outbox_events WHERE tenant_id=$1::uuid AND status='PENDING') pending,(SELECT count(*) FROM reader_summary_jobs WHERE tenant_id=$1::uuid) jobs,(SELECT consumed FROM usage_quota_buckets WHERE tenant_id=$1::uuid) quota",[t]);expect(rows.rows[0]).toEqual({pending:'1',jobs:'2',quota:2});
 }finally{await uow.close();await admin.end()}
},30000);
