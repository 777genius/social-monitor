import type { Provider } from '@nestjs/common';
import { resolvePostgresRuntimePoolConfig, type PostgresRuntimePoolConfig } from '@social-monitor/platform-persistence';
import { SUMMARY_PERSISTENCE_MODE, SUMMARY_JOB_QUEUE_MODE, type SummaryPersistenceMode, type SummaryJobQueueMode, resolveSummaryJobQuotaPerHour } from './summary-provider-tokens';
export const READER_SUMMARY_REQUEST_TRANSACTION_CONFIG = Symbol('READER_SUMMARY_REQUEST_TRANSACTION_CONFIG');
export type ReaderSummaryRequestTransactionConfig = {readonly postgres: PostgresRuntimePoolConfig;readonly quotaPerHour:number};
export const resolveReaderSummaryRequestTransactionConfig = (env:NodeJS.ProcessEnv,persistence:SummaryPersistenceMode,queue:SummaryJobQueueMode):ReaderSummaryRequestTransactionConfig | null => {
  const flag=env.READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED;
  if(flag===undefined || flag==='false')return null;
  if(flag!=='true')throw Error('READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED must be true or false');
  if(persistence!=='prisma' || queue!=='rabbitmq')throw Error('Reader summary transactional outbox requires prisma and rabbitmq');
  return {postgres:resolvePostgresRuntimePoolConfig(env),quotaPerHour:resolveSummaryJobQuotaPerHour(env)};
};
export const readerSummaryRequestTransactionConfigProvider:Provider = {
  provide: READER_SUMMARY_REQUEST_TRANSACTION_CONFIG,
  useFactory: (persistence:SummaryPersistenceMode,queue:SummaryJobQueueMode) => resolveReaderSummaryRequestTransactionConfig(process.env,persistence,queue),
  inject: [SUMMARY_PERSISTENCE_MODE,SUMMARY_JOB_QUEUE_MODE],
};
