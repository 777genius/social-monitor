import type { AcquireScanLeaseCommand, ScanLease, ScanLeasePort } from '../../ports';

// Process-local leases are handles, not authority conferred by a copied token.
// The owner lookup lets other in-memory persistence adapters check revocation
// synchronously with their write, without sharing one global lease store.
const leaseOwners = new WeakMap<ScanLease, InMemoryScanLeaseAdapter>();

export const isCurrentInMemoryScanLease = (lease: ScanLease, now: Date): boolean => {
  const current = leaseOwners.get(lease)?.current(lease);
  return current === lease && current.expiresAt > now;
};

export class InMemoryScanLeaseAdapter implements ScanLeasePort {
  private readonly leases = new Map<string, ScanLease>();
  private readonly sourceOwners = new Map<string, ScanLease>();

  async acquire(command: AcquireScanLeaseCommand): Promise<ScanLease | null> {
    const key = leaseKey(command);
    const existing = this.leases.get(key);

    if (existing !== undefined && existing.expiresAt.getTime() > command.leasedAt.getTime()) {
      return null;
    }
    const source = sourceKey(command);
    // A deadline does not prove that a previously started operation stopped.
    // Keep this process-local source guard until the exact handle is released.
    if (source !== undefined && this.sourceOwners.has(source)) {
      return null;
    }

    const lease: ScanLease = {
      tenantId: command.tenantId,
      workspaceId: command.workspaceId,
      scanJobId: command.scanJobId,
      ...(command.sourceBindingId === undefined ? {} : { sourceBindingId: command.sourceBindingId }),
      workerId: command.workerId,
      fencingToken: `${command.scanJobId}:${command.workerId}:${command.leasedAt.getTime()}`,
      leasedAt: command.leasedAt,
      expiresAt: new Date(command.leasedAt.getTime() + command.ttlSeconds * 1000),
    };
    this.leases.set(key, lease);
    if (source !== undefined) this.sourceOwners.set(source, lease);
    leaseOwners.set(lease, this);

    return lease;
  }

  async release(lease: ScanLease): Promise<void> {
    const key = leaseKey(lease);
    const existing = this.leases.get(key);

    if (existing === lease) {
      this.leases.delete(key);
    }
    const source = sourceKey(lease);
    if (source !== undefined && this.sourceOwners.get(source) === lease) {
      this.sourceOwners.delete(source);
    }
  }

  current(params: Pick<ScanLease, 'tenantId' | 'workspaceId' | 'scanJobId'>): ScanLease | null {
    return this.leases.get(leaseKey(params)) ?? null;
  }
}

const leaseKey = (params: Pick<ScanLease, 'tenantId' | 'workspaceId' | 'scanJobId'>): string =>
  JSON.stringify([params.tenantId, params.workspaceId, params.scanJobId]);

const sourceKey = (params: Pick<ScanLease, 'tenantId' | 'workspaceId' | 'sourceBindingId'>): string | undefined =>
  params.sourceBindingId === undefined
    ? undefined
    : JSON.stringify([params.tenantId, params.workspaceId, params.sourceBindingId]);
