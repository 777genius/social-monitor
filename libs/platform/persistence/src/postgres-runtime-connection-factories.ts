export const POSTGRES_RUNTIME_CONNECTION_FACTORIES = {
  delivery: 'libs/delivery/adapters/persistence/prisma/prisma-delivery-connection.ts',
  eventStore:
    'libs/platform/events/src/adapters/prisma/prisma-event-store-connection.ts',
  feed: 'libs/feed/adapters/persistence/prisma/prisma-feed-connection.ts',
  identity:
    'libs/identity/adapters/persistence/prisma/prisma-identity-connection.ts',
  ingestion:
    'libs/ingestion/adapters/persistence/prisma/prisma-ingestion-connection.ts',
  ingestionWorker:
    'apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection.ts',
  monitoring:
    'libs/monitoring/adapters/persistence/prisma/prisma-monitoring-connection.ts',
  relevance:
    'libs/relevance/adapters/persistence/prisma/prisma-relevance-connection.ts',
  readerValue: 'libs/relevance/infrastructure/reader-value/prisma-reader-value-connection.ts',
  socialResearch:
    'libs/social-research/infrastructure/cache/prisma-social-research-connection.ts',
  subscriptions:
    'libs/subscriptions/adapters/persistence/prisma/prisma-subscriptions-connection.ts',
  summary:
    'libs/summary/adapters/persistence/prisma/prisma-summary-connection.ts',
  summaryRequest:
    'libs/summary/adapters/composition/prisma-reader-summary-request-unit-of-work.ts',
  usage: 'libs/usage/adapters/persistence/prisma/prisma-usage-connection.ts',
} as const;

export type PostgresRuntimeConnectionFactoryId =
  keyof typeof POSTGRES_RUNTIME_CONNECTION_FACTORIES;
