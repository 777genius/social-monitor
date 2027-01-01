import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { PrismaScanLeaseAdapter } from './prisma-scan-lease.adapter';

describe('Prisma source admission provider scope', () => {
  it.each([undefined, '', '  '])('rejects a source admission without a provider: %j', async (providerKey) => {
    const client = { $transaction: jest.fn() };
    const adapter = new PrismaScanLeaseAdapter(client as unknown as PrismaIngestionClient,
      { generate: () => 'synthetic-id' });
    await expect(adapter.acquire({ tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
      sourceBindingId: 'binding', scanJobId: 'job', providerKey, workerId: 'worker',
      leasedAt: new Date('2026-01-01T00:00:00Z'), ttlSeconds: 60 })).rejects.toThrow('Source admission requires a provider identity');
    expect(client.$transaction).not.toHaveBeenCalled();
  });
});
