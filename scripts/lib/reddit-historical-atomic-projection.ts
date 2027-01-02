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
  guard?: (transaction: PrismaIngestionClient) => Promise<void>,
): SourceFeedTransactionPort {
  return {
    run: operation => {
      const execute = () => connection.$transaction(async raw => {
      const transaction = raw as unknown as PrismaIngestionClient & ConstructorParameters<typeof PrismaFeedProjectionAdapter>[0];
      if (transaction.$executeRawUnsafe === undefined) throw new Error('Historical Reddit lock timeout unavailable');
      await transaction.$executeRawUnsafe("SET LOCAL lock_timeout = '1000ms'");
      if (guard !== undefined) await guard(transaction);
      // Prisma date parameters must be interpreted consistently even when the
      // database session default is a non-UTC zone. Scoped to this transaction.
      await transaction.$executeRawUnsafe("SET LOCAL TIME ZONE 'UTC'");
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
      const insertOnlyFeed = xInsertOnlyFeedTransaction(transaction);
      const baseline = guard === undefined ? undefined : insertOnlyRedditBaseline(transaction.feedSignalBaselineSample);
      const feedClient = new Proxy(insertOnlyFeed, {
        get(target, property) {
          if (property === '$transaction') return undefined;
          return property === 'feedSignalBaselineSample' && baseline !== undefined ? baseline : Reflect.get(target, property, target);
        },
      });
      return operation({ sourceItems, feedProjection: new PrismaFeedProjectionAdapter(feedClient, ids) });
      }, { isolationLevel: 'Serializable', maxWait: 30_000, timeout: 300_000 });
      // An admitted native attempt must never silently retry uncertain writes.
      return guard === undefined ? withPrismaWriteRetry(execute) : execute();
    },
  };
}

/** A prepared import creates baselines only; surprises fail closed instead of updating or deleting. */
export function insertOnlyRedditBaseline<T extends object>(baseline:T):T {
  return new Proxy(baseline, {
    get(target, property) {
      if (property === 'upsert') return async (args: {create: unknown}) => {
        const create = Reflect.get(target, 'create') as ((value: {data: unknown}) => Promise<unknown>) | undefined;
        if (create === undefined) throw new Error('Historical Reddit baseline create unavailable');
        return create.call(target, {data: args.create});
      };
      if (property === 'deleteMany') return async (args: {where: unknown}) => {
        const find = Reflect.get(target, 'findFirst') as ((value: {where: unknown}) => Promise<unknown>) | undefined;
        if (find === undefined || await find.call(target, {where: args.where}) !== null)
          throw new Error('Historical Reddit refuses existing baseline mutation');
        return {count: 0};
      };
      return Reflect.get(target, property, target);
    },
  });
}
