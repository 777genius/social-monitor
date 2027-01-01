import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ProjectFeedItemsCommand, ProjectSourceEngagementCommand } from '@social-monitor/ingestion/ports';
import type { PrismaFeedClient } from './prisma-feed-client';
import { PrismaFeedProjectionAdapter } from './prisma-feed-projection.adapter';
import { PrismaSourceEngagementProjectionAdapter } from './prisma-source-engagement-projection.adapter';
import type { PrismaSourceEngagementClient } from './prisma-source-engagement-client';

const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'), interestId: 'interest',
  sourceBindingId: 'binding', providerKey: 'fake-source' };
const command: ProjectFeedItemsCommand = { ...scope, sourceItems: [], scan: { scanJobId: 'job', admissionId: 'admission' },
  snapshots: { interestQuerySnapshot: { interestId: scope.interestId, query: 'synthetic' },
    sourceBindingSnapshot: { sourceBindingId: scope.sourceBindingId, providerKey: scope.providerKey,
      sourceQuery: { mode: 'search', query: 'synthetic' } }, workspaceScopeSnapshot: scope } };
const ids = { generate: () => 'fixture' };

it('rejects worker feed projection without a transaction', async () => {
  const adapter = new PrismaFeedProjectionAdapter({} as PrismaFeedClient, ids);
  await expect(adapter.project(command)).rejects.toThrow('requires a database transaction');
});

it('does not write feed data when the admission is unavailable', async () => {
  const query = jest.fn().mockResolvedValue([]), write = jest.fn();
  const tx = { $queryRaw: query, feedItem: { upsert: write } };
  const client = { $transaction: async (work: (value: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaFeedClient;
  await expect(new PrismaFeedProjectionAdapter(client, ids).project(command)).rejects.toThrow('Scan feed admission unavailable');
  expect(query).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

const engagement: ProjectSourceEngagementCommand = { ...scope, scanJobId: 'job',
  scan: { scanJobId: 'job', admissionId: 'admission' }, observedAt: new Date(),
  samples: [{ externalId: 'synthetic', publishedAt: new Date(), metrics: { likes: 1 },
    metricsFingerprint: 'synthetic', providerMetadataPatch: { likes: 1 }, refreshReadModels: true }] };

it('blocks an unadmitted metrics update before source or feed mutations', async () => {
  const query = jest.fn().mockResolvedValue([]), sourceRead = jest.fn();
  const tx = { $queryRaw: query, sourceItem: { findFirst: sourceRead } };
  const client = { $transaction: async (work: (value: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaSourceEngagementClient;
  const adapter = new PrismaSourceEngagementProjectionAdapter(client, ids);
  await expect(adapter.project(engagement)).rejects.toThrow('Scan engagement admission unavailable');
  expect(sourceRead).not.toHaveBeenCalled();
});

it('defers retention without deleting another source when admission is unavailable', async () => {
  const query = jest.fn().mockResolvedValue([]), remove = jest.fn();
  const tx = { $queryRaw: query, sourceItemEngagementObservation: { deleteMany: remove },
    sourceItemEngagementDailyRollup: { deleteMany: remove } };
  const client = { $transaction: async (work: (value: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaSourceEngagementClient;
  const adapter = new PrismaSourceEngagementProjectionAdapter(client, ids);
  expect(await adapter.project({ ...engagement, samples: [] })).toMatchObject({ retentionPurgeDeferred: true });
  expect(remove).not.toHaveBeenCalled();
});

it('rejects a scan handle from a different engagement job before mutation', async () => {
  const transaction = jest.fn();
  const adapter = new PrismaSourceEngagementProjectionAdapter({ $transaction: transaction } as unknown as PrismaSourceEngagementClient, ids);
  await expect(adapter.project({ ...engagement, scan: { scanJobId: 'different', admissionId: 'admission' } }))
    .rejects.toThrow('Scan engagement job mismatch');
  expect(transaction).not.toHaveBeenCalled();
});
