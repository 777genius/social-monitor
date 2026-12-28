import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { FindScanCursorQuery } from '../../ports';
import type { PrismaIngestionClient } from './prisma/prisma-ingestion-client';
import { PrismaScanCursorRepository } from './prisma/prisma-scan-cursor.repository';
import { cursorFromPrisma } from './prisma/prisma-ingestion-records';
import { InMemoryScanCursorRepository } from './in-memory-scan-cursor.repository';

describe('scan cursor provider scope', () => {
  it('does not decode a legacy checkpoint with no verified provider', () => {
    expect(cursorFromPrisma({ id: 'id', tenantId: 'tenant', workspaceId: 'workspace', sourceBindingId: 'binding',
      providerKey: null, cursorPayload: { cursor: 'synthetic-legacy' }, updatedAt: new Date() })).toBeNull();
  });
  it.each([undefined, '', ' provider '])('rejects invalid provider identity before persistence: %j', async (providerKey) => {
    const delegate = { findFirst: jest.fn(), upsert: jest.fn() };
    const prisma = new PrismaScanCursorRepository({ cursorCheckpoint: delegate } as unknown as PrismaIngestionClient,
      { generate: () => 'fixture' });
    const memory = new InMemoryScanCursorRepository();
    const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'), sourceBindingId: 'binding', providerKey } as FindScanCursorQuery;
    for (const repository of [prisma, memory]) {
      await expect(repository.findBySourceBinding(scope)).rejects.toThrow('Source cursor requires a provider identity');
      await expect(repository.save({ ...scope, cursor: 'synthetic', committedAt: new Date() }))
        .rejects.toThrow('Source cursor requires a provider identity');
    }
    expect(delegate.findFirst).not.toHaveBeenCalled();
    expect(delegate.upsert).not.toHaveBeenCalled();
  });
});
