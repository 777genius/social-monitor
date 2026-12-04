import type { Provider } from '@nestjs/common';
import { CryptoIdGenerator, SystemClock } from '@social-monitor/shared-kernel';
import { PrismaReaderSummaryRequestUnitOfWork } from '../../adapters/composition/prisma-reader-summary-request-unit-of-work';
import { TransactionalReaderSummaryRequest } from '../../adapters/composition/transactional-reader-summary-request';
import { UsageSummaryQuotaAdapter } from '../../adapters/quota/usage-summary-quota.adapter';
import { RequestReaderSummaryUseCase, type ReaderSummarySelectionStrategyResolver } from '../../features/request-reader-summary/request-reader-summary.use-case';
import type { ReaderSummaryJobQueuePort, ReaderSummaryJobRepositoryPort } from '../../ports';
import { READER_SUMMARY_JOB_QUEUE, READER_SUMMARY_JOB_REPOSITORY, READER_SUMMARY_SELECTION_STRATEGY } from './summary-provider-tokens';
import { READER_SUMMARY_REQUEST_TRANSACTION_CONFIG, type ReaderSummaryRequestTransactionConfig } from './summary-reader-request-provider-tokens';
export const readerSummaryRequestProvider:Provider = {
 provide:RequestReaderSummaryUseCase,
 useFactory:(jobs:ReaderSummaryJobRepositoryPort,queue:ReaderSummaryJobQueuePort,quota:UsageSummaryQuotaAdapter,strategy:ReaderSummarySelectionStrategyResolver,config:ReaderSummaryRequestTransactionConfig | null)=>{
  const ids=new CryptoIdGenerator(),clock=new SystemClock();
  if(config!==null)return PrismaReaderSummaryRequestUnitOfWork.create(config.postgres,clock,config.quotaPerHour)
    .then(uow=>new TransactionalReaderSummaryRequest(uow,ids,clock,strategy));
  return new RequestReaderSummaryUseCase(jobs,queue,quota,ids,clock,strategy);
 },
 inject:[READER_SUMMARY_JOB_REPOSITORY,READER_SUMMARY_JOB_QUEUE,UsageSummaryQuotaAdapter,READER_SUMMARY_SELECTION_STRATEGY,READER_SUMMARY_REQUEST_TRANSACTION_CONFIG],
};
