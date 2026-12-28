import { cleanRealDayFeedProjectionClient } from './clean-real-day-provider-acquisition';
import type { PrismaFeedClient } from '@social-monitor/feed/adapters/persistence/prisma/prisma-feed-client';

function transactionalFixture(options: { settingError?: Error } = {}) {
  const events: string[] = [];
  const committed: string[] = [];
  let transactionClient: unknown;
  const transaction = jest.fn(async (operation: (tx: never) => Promise<unknown>) => {
    const staged: string[] = [];
    events.push('begin');
    const client = {
      $executeRawUnsafe: async (sql: string) => {
        events.push(`sql:${sql}`);
        if (options.settingError) throw options.settingError;
        return 0;
      },
      feedItem: { upsert: async () => { events.push('write'); staged.push('feed-row'); return {}; } },
      feedSignalBaselineSample: {},
    };
    transactionClient = client;
    try {
      const result = await operation(client as never);
      committed.push(...staged);
      events.push('commit');
      return result;
    } catch (error) {
      events.push('rollback');
      throw error;
    }
  });
  const connection = { feedItem: {} as never, feedSignalBaselineSample: {} as never, $transaction: transaction as never };
  return { connection, transaction, events, committed, getTransactionClient: () => transactionClient };
}

const serializable = { isolationLevel: 'Serializable' as const };

describe('clean real-day feed lock timeout', () => {
  it('sets a fixed local timeout before the operation in the same transaction', async () => {
    const fixture = transactionalFixture();
    const client = cleanRealDayFeedProjectionClient(fixture.connection, { lockTimeoutMs: 1000 });
    const result = await client.$transaction(async (tx) => {
      expect(tx).toBe(fixture.getTransactionClient());
      await tx.feedItem.upsert({} as never);
      return 'completed';
    }, serializable);
    expect(result).toBe('completed');
    expect(fixture.events).toEqual(['begin', "sql:SET LOCAL lock_timeout = '1000ms'", 'write', 'commit']);
    expect(fixture.committed).toEqual(['feed-row']);
    expect(fixture.transaction).toHaveBeenCalledTimes(1);
    expect(fixture.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'Serializable', maxWait: 30_000, timeout: 300_000,
    });
  });

  it('does not execute the operation when local timeout setup fails', async () => {
    const failure = new Error('synthetic timeout setup failure');
    const fixture = transactionalFixture({ settingError: failure });
    const client = cleanRealDayFeedProjectionClient(fixture.connection, { lockTimeoutMs: 1000 });
    const operation = jest.fn(async () => 'unexpected');
    await expect(client.$transaction(operation, serializable)).rejects.toBe(failure);
    expect(operation).not.toHaveBeenCalled();
    expect(fixture.events).toEqual(['begin', "sql:SET LOCAL lock_timeout = '1000ms'", 'rollback']);
    expect(fixture.committed).toEqual([]);
    expect(fixture.transaction).toHaveBeenCalledTimes(1);
  });

  it('fails closed when a transaction cannot set the timeout', async () => {
    const operation = jest.fn(async () => 'unexpected');
    const connection = { feedItem: {} as never, feedSignalBaselineSample: {} as never,
      $transaction: (async (run: (tx: never) => Promise<unknown>) => run({} as never)) as never };
    await expect(cleanRealDayFeedProjectionClient(connection, { lockTimeoutMs: 1000 })
      .$transaction(operation, serializable)).rejects.toThrow('Experimental feed lock timeout unavailable');
    expect(operation).not.toHaveBeenCalled();
  });

  it('rolls back an operation failure without repeating the transaction', async () => {
    const failure = new Error('synthetic feed conflict');
    const fixture = transactionalFixture();
    const client = cleanRealDayFeedProjectionClient(fixture.connection, { lockTimeoutMs: 1000 });
    const operation = jest.fn(async (tx: PrismaFeedClient) => {
      await tx.feedItem.upsert({} as never);
      throw failure;
    });
    await expect(client.$transaction(operation, serializable)).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(fixture.transaction).toHaveBeenCalledTimes(1);
    expect(fixture.events).toEqual(['begin', "sql:SET LOCAL lock_timeout = '1000ms'", 'write', 'rollback']);
    expect(fixture.committed).toEqual([]);
  });

  it('preserves the existing transaction budget and performs no SET without the option', async () => {
    const fixture = transactionalFixture();
    const client = cleanRealDayFeedProjectionClient(fixture.connection);
    await client.$transaction(async (tx) => { await tx.feedItem.upsert({} as never); }, serializable);
    expect(fixture.events).toEqual(['begin', 'write', 'commit']);
    expect(fixture.committed).toEqual(['feed-row']);
    expect(fixture.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'Serializable', maxWait: 30_000, timeout: 300_000,
    });
  });
});
