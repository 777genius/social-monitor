import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import { InMemoryScanLeaseAdapter } from './in-memory-scan-lease.adapter';

const scope = { tenantId: tenantId('synthetic-tenant'), workspaceId: workspaceId('synthetic-workspace'),
  workerId: 'synthetic-worker', leasedAt: new Date('2026-12-01T00:00:00Z'), ttlSeconds: 1 };

describe('InMemoryScanLeaseAdapter source admission', () => {
  it('holds an occupied source beyond expiry while allowing another source to run', async () => {
    const leases = new InMemoryScanLeaseAdapter();
    const a = await leases.acquire({ ...scope, scanJobId: 'job-a', sourceBindingId: 'source-a' });
    expect(a).not.toBeNull();
    const later = new Date(scope.leasedAt.getTime() + 10_000);
    await expect(leases.acquire({ ...scope, leasedAt: later, scanJobId: 'job-a-2', sourceBindingId: 'source-a' }))
      .resolves.toBeNull();
    const b = await leases.acquire({ ...scope, leasedAt: later, scanJobId: 'job-b', sourceBindingId: 'source-b' });
    expect(b).not.toBeNull();
    await leases.release({ ...a! });
    await expect(leases.acquire({ ...scope, leasedAt: later, scanJobId: 'job-a-2', sourceBindingId: 'source-a' }))
      .resolves.toBeNull();
    await leases.release(b!);
    await leases.release(a!);
    const next = await leases.acquire({ ...scope, leasedAt: later, scanJobId: 'job-a-2', sourceBindingId: 'source-a' });
    expect(next).not.toBeNull();
    await leases.release(a!);
    await expect(leases.acquire({ ...scope, leasedAt: later, scanJobId: 'job-a-3', sourceBindingId: 'source-a' }))
      .resolves.toBeNull();
  });

  it('releases the exact old source after an expired job key was replaced', async () => {
    const leases = new InMemoryScanLeaseAdapter();
    const a = await leases.acquire({ ...scope, scanJobId: 'same-job', sourceBindingId: 'source-a' });
    const later = new Date(scope.leasedAt.getTime() + 10_000);
    const b = await leases.acquire({ ...scope, leasedAt: later, scanJobId: 'same-job', sourceBindingId: 'source-b' });
    expect(b).not.toBeNull();
    await leases.release(a!);
    await expect(leases.acquire({ ...scope, leasedAt: later, scanJobId: 'another-job', sourceBindingId: 'source-a' }))
      .resolves.not.toBeNull();
    await expect(leases.acquire({ ...scope, leasedAt: later, scanJobId: 'third-job', sourceBindingId: 'source-b' }))
      .resolves.toBeNull();
  });
});
