import { DomainError, err, ok, tenantId, workspaceId } from '@social-monitor/shared-kernel';

import type { ScanLease, ScanLeasePort } from '../../ports';
import { executeWithScanLease } from './execute-with-scan-lease';

const guarded: ScanLease = {
  tenantId: tenantId('tenant'), workspaceId: workspaceId('workspace'),
  scanJobId: 'job', sourceBindingId: 'source', retainOnFailure: true,
  workerId: 'worker', fencingToken: 'token', leasedAt: new Date('2026-12-01T00:00:00Z'),
  expiresAt: new Date('2026-12-01T00:01:00Z'),
};

describe('executeWithScanLease durable source admission', () => {
  it('retains an admission after an unverified failure', async () => {
    const release = jest.fn(async () => {});
    const leases: ScanLeasePort = { acquire: async () => null, release };
    const result = await executeWithScanLease(async () => err(new Error('synthetic failure')), leases, guarded);
    expect(result.ok).toBe(false);
    expect(release).not.toHaveBeenCalled();
  });

  it('reports a retained admission without losing the recorded failure', async () => {
    const release = jest.fn(async () => {});
    const leases: ScanLeasePort = { acquire: async () => null, release };
    const failure = new DomainError('external.dependency_unavailable', 'synthetic', {
      reason: 'scan_failure_recorded', failureMetadata: { providerKey: 'x-twitter', retryable: true },
    });
    const result = await executeWithScanLease(async () => err(failure), leases, guarded);
    expect(result).toMatchObject({ ok: false, error: { code: failure.code, message: failure.message,
      details: { ...failure.details, sourceAdmissionRetained: true } } });
    expect(release).not.toHaveBeenCalled();
  });

  it('releases after a successful operation and retains cleanup errors', async () => {
    const release = jest.fn(async () => { throw new Error('synthetic cleanup failure'); });
    const leases: ScanLeasePort = { acquire: async () => null, release };
    const result = await executeWithScanLease(async () => ok('value'), leases, guarded);
    expect(release).toHaveBeenCalledWith(guarded);
    expect(result).toMatchObject({ ok: false, error: { code: 'external.dependency_unavailable' } });
  });

  it('keeps legacy in-memory failure cleanup behavior', async () => {
    const release = jest.fn(async () => {});
    const leases: ScanLeasePort = { acquire: async () => null, release };
    const ordinary: ScanLease = { tenantId: guarded.tenantId, workspaceId: guarded.workspaceId,
      scanJobId: guarded.scanJobId, workerId: guarded.workerId, fencingToken: guarded.fencingToken,
      leasedAt: guarded.leasedAt, expiresAt: guarded.expiresAt };
    await executeWithScanLease(async () => err(new Error('synthetic failure')), leases, ordinary);
    expect(release).toHaveBeenCalledWith(ordinary);
  });
});
