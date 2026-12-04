import { ReaderSummaryJob, resolveReaderSummaryPeriod } from '@social-monitor/summary/domain';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { PrismaReaderSummaryJobRepository, PrismaTransactionalReaderSummaryJobRepository } from './prisma-reader-summary-job.repository';
const at=new Date('2026-12-02T12:00:00Z');
const job=()=>ReaderSummaryJob.request({id:'TEST',tenantId:tenantId('TEST-tenant'),workspaceId:workspaceId('TEST-workspace'),scope:{type:'workspace'},period:resolveReaderSummaryPeriod({cadence:'daily',now:at}),requestedAt:at,idempotencyKey:'TEST'});
test('standalone repository retries save conflict',async()=>{const upsert=jest.fn().mockRejectedValueOnce({code:'P2034'}).mockResolvedValue({});await new PrismaReaderSummaryJobRepository({readerSummaryJob:{upsert}} as never).save(job());expect(upsert).toHaveBeenCalledTimes(2)});
test('transaction repository propagates save conflict without nested retry',async()=>{const failure={code:'P2034'};const upsert=jest.fn().mockRejectedValue(failure);await expect(new PrismaTransactionalReaderSummaryJobRepository({readerSummaryJob:{upsert}} as never).save(job())).rejects.toBe(failure);expect(upsert).toHaveBeenCalledTimes(1)});
