import { resolveReaderSummaryRequestTransactionConfig } from './summary-reader-request-provider-tokens';
test('rollout flag defaults off and rejects misconfiguration',()=>{
 expect(resolveReaderSummaryRequestTransactionConfig({},'prisma','rabbitmq')).toBeNull();
 expect(resolveReaderSummaryRequestTransactionConfig({READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED:'false'},'in-memory','in-memory')).toBeNull();
 expect(()=>resolveReaderSummaryRequestTransactionConfig({READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED:'yes'},'prisma','rabbitmq')).toThrow();
 expect(()=>resolveReaderSummaryRequestTransactionConfig({READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED:'true'},'in-memory','rabbitmq')).toThrow();
 expect(()=>resolveReaderSummaryRequestTransactionConfig({READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED:'true'},'prisma','in-memory')).toThrow();
});
test('explicit true plus durable modes enables transactional configuration',()=>{
 const config=resolveReaderSummaryRequestTransactionConfig({READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED:'true',DATABASE_URL:'postgresql://TEST:password@localhost:5432/TEST',POSTGRES_RUNTIME_PROCESS:'daily-runner',POSTGRES_RUNTIME_POOL_MIN:'0',POSTGRES_RUNTIME_POOL_MAX:'2'},'prisma','rabbitmq');expect(config).not.toBeNull();
});
