import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { SourceItem } from '../../../domain';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { PrismaSourceItemRepository } from './prisma-source-item.repository';

const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
  sourceBindingId: 'source-a', providerKey: 'fake-source' };
const scan = { sourceBindingId: scope.sourceBindingId, scanJobId: 'job', admissionId: 'admission' };

it('fails a scan write without a transaction or with mismatched item scope', async () => {
  const noTransaction = new PrismaSourceItemRepository({} as PrismaIngestionClient);
  await expect(noTransaction.saveBatch({ ...scope, items: [], scan })).rejects.toThrow('require a database transaction');
  const transaction = jest.fn();
  const repository = new PrismaSourceItemRepository({ $transaction: transaction } as unknown as PrismaIngestionClient);
  const item = SourceItem.ingest({ ...scope, sourceBindingId: 'source-b', id: 'item', externalId: 'fixture',
    canonicalUrl: 'https://example.test/', title: 'Synthetic', body: 'Synthetic', publishedAt: new Date(), ingestedAt: new Date() });
  await expect(repository.saveBatch({ ...scope, items: [item], scan })).rejects.toThrow('scope mismatch');
  expect(transaction).not.toHaveBeenCalled();
});

it('does not write source items when the exact admission is missing', async () => {
  const query = jest.fn().mockResolvedValue([]);
  const create = jest.fn();
  const tx = { $queryRaw: query, sourceItem: { create } };
  const repository = new PrismaSourceItemRepository({ $transaction: async (work: (client: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaIngestionClient);
  await expect(repository.saveBatch({ ...scope, items: [], scan })).rejects.toThrow('Scan source admission unavailable');
  expect(create).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledTimes(1);
});
