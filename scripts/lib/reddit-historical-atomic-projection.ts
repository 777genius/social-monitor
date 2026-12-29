import { PrismaFeedProjectionAdapter } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-projection.adapter';
import { saveSourceItemBatchWithinTransaction } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item-batch-writer';
import type { PrismaIngestionClient } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import type { SourceFeedTransactionPort, SourceItemRepositoryPort } from '@social-monitor/ingestion/ports';
import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { IdGenerator } from '@social-monitor/shared-kernel';
import type { PrismaIngestionWorkerConnection } from '../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import { xInsertOnlyFeedTransaction } from './x-historical-missing-only';

/** Bounded historical Reddit only: source and feed writes commit or roll back together. */
export function redditHistoricalAtomicProjection(
  connection: Pick<PrismaIngestionWorkerConnection, '$transaction'>, ids: IdGenerator,
): SourceFeedTransactionPort {
  return {
    run: operation => withPrismaWriteRetry(() => connection.$transaction(async raw => {
      const transaction = raw as unknown as PrismaIngestionClient & ConstructorParameters<typeof PrismaFeedProjectionAdapter>[0];
      if (transaction.$executeRawUnsafe === undefined) throw new Error('Historical Reddit lock timeout unavailable');
      await transaction.$executeRawUnsafe("SET LOCAL lock_timeout = '1000ms'");
      const sourceItems: SourceItemRepositoryPort = {
        async saveBatch(command) {
          if (command.providerKey !== 'reddit') throw new Error('Atomic historical projection requires Reddit');
          const identities = command.items.map(item => item.toSnapshot().externalId);
          if (new Set(identities).size !== identities.length) throw new Error('Duplicate historical Reddit identity');
          return saveSourceItemBatchWithinTransaction({ transaction, command,
            writeMode: 'insert-missing-reddit', archiveOnly: false });
        },
      };
      // A Prisma transaction cannot nest another transaction. Preserve the
      // insert-only feed proxy while preventing adapter-level nested retries.
      const feedClient = new Proxy(xInsertOnlyFeedTransaction(transaction), {
        get(target, property) { return property === '$transaction' ? undefined : Reflect.get(target, property, target); },
      });
      return operation({ sourceItems, feedProjection: new PrismaFeedProjectionAdapter(feedClient, ids) });
    }, { isolationLevel: 'Serializable', maxWait: 30_000, timeout: 300_000 })),
  };
}
