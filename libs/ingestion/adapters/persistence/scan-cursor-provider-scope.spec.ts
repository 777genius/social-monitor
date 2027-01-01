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
  it('fails closed when a worker cursor has no valid admission', async () => {
    const delegate = { upsert: jest.fn(), findFirst: jest.fn() };
    const queryRaw = jest.fn(async () => []);
    const prisma = new PrismaScanCursorRepository({ cursorCheckpoint: delegate, $queryRaw: queryRaw } as unknown as PrismaIngestionClient,
      { generate: () => 'fixture' });
    const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'), sourceBindingId: 'binding',
      providerKey: 'fake-source', cursor: 'synthetic', committedAt: new Date() };
    await expect(prisma.save({ ...scope, scan: { scanJobId: 'job' } })).rejects.toThrow('Scan cursor admission unavailable');
    expect(queryRaw).not.toHaveBeenCalled();
    await expect(prisma.save({ ...scope, scan: { scanJobId: 'job', admissionId: 'stale' } }))
      .rejects.toThrow('Scan cursor admission unavailable');
    expect(delegate.upsert).not.toHaveBeenCalled();
  });
  it('does not treat missing cursor authority as a first scan', async () => {
    const queryRaw = jest.fn(async () => [] as unknown[]);
    const prisma = new PrismaScanCursorRepository({ $queryRaw: queryRaw } as unknown as PrismaIngestionClient,
      { generate: () => 'fixture' });
    const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
      sourceBindingId: 'binding', providerKey: 'fake-source' };
    await expect(prisma.findBySourceBinding(scope)).rejects.toThrow('Scan cursor admission unavailable');
    expect(queryRaw).not.toHaveBeenCalled();
    await expect(prisma.findBySourceBinding({ ...scope, scan: { scanJobId: 'job', admissionId: 'admission' } }))
      .rejects.toThrow('Scan cursor authority unavailable');
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
  it('does not return the transient scan admission from memory', async () => {
    const memory = new InMemoryScanCursorRepository();
    const scope = { tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'), sourceBindingId: 'binding', providerKey: 'fake-source' };
    await memory.save({ ...scope, cursor: 'synthetic', committedAt: new Date(), scan: { scanJobId: 'job', admissionId: 'admission' } });
    expect(await memory.findBySourceBinding(scope)).not.toHaveProperty('scan');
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
