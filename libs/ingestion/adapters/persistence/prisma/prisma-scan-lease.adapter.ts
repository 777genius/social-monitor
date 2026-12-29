import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { IdGenerator } from '@social-monitor/shared-kernel';

import type { AcquireScanLeaseCommand, ScanLease, ScanLeasePort } from '../../../ports';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { scanLeaseFromPrisma } from './prisma-ingestion-records';
import { withSourceAdmissionTransaction, type SourceScanAdmissionTransaction } from './prisma-source-scan-admission';

export type SourceAdmissionIdResolver = (transaction: SourceScanAdmissionTransaction,
  command: AcquireScanLeaseCommand) => Promise<string>;

export class PrismaScanLeaseAdapter implements ScanLeasePort {
  constructor(
    private readonly prisma: PrismaIngestionClient,
    private readonly ids: IdGenerator,
    private readonly resolveAdmissionId?: SourceAdmissionIdResolver,
  ) {}

  async acquire(command: AcquireScanLeaseCommand): Promise<ScanLease | null> {
    if (this.resolveAdmissionId !== undefined && !command.sourceBindingId?.trim()) {
      throw new Error('Attempt-bound lease requires a source binding');
    }
    const expiresAt = new Date(command.leasedAt.getTime() + command.ttlSeconds * 1000);
    const leaseId = this.ids.generate();
    const admissionId = command.sourceBindingId === undefined ? undefined : this.ids.generate();
    if (admissionId !== undefined && (command.providerKey === undefined || !command.providerKey.trim())) {
      throw new Error('Source admission requires a provider identity');
    }
    const fencingToken = leaseId;
    const createLease = async (client: Pick<PrismaIngestionClient, 'scanLeaseEntry'>) => {
      await client.scanLeaseEntry.deleteMany({ where: {
        tenantId: command.tenantId, workspaceId: command.workspaceId,
        scanJobId: command.scanJobId, expiresAt: { lte: command.leasedAt },
      } });
      return client.scanLeaseEntry.create({ data: {
        id: leaseId, tenantId: command.tenantId, workspaceId: command.workspaceId,
        scanJobId: command.scanJobId, workerId: command.workerId, fencingToken,
        leasedAt: command.leasedAt, expiresAt,
      } });
    };

    try {
      const acquired = await withPrismaWriteRetry<{ record: Awaited<ReturnType<typeof createLease>>; admissionId: string | undefined }>(() => admissionId === undefined
        ? createLease(this.prisma).then(record => ({ record, admissionId: undefined }))
        : withSourceAdmissionTransaction(this.prisma, async (transaction) => {
          const effectiveAdmissionId = this.resolveAdmissionId === undefined ? admissionId
            : await this.resolveAdmissionId(transaction, command);
          await transaction.sourceScanAdmission.create({ data: {
            id: effectiveAdmissionId, tenantId: command.tenantId, workspaceId: command.workspaceId,
            sourceBindingId: command.sourceBindingId!, providerKey: command.providerKey!, scanJobId: command.scanJobId, acquiredAt: command.leasedAt,
          } });
          return { record: await createLease(transaction), admissionId: effectiveAdmissionId };
        }));
      return { ...scanLeaseFromPrisma(acquired.record), ...(acquired.admissionId === undefined ? {} : {
        sourceBindingId: command.sourceBindingId!, sourceAdmissionId: acquired.admissionId, retainOnFailure: true as const,
      }) };
    } catch (error) {
      if (isUniqueLeaseConflict(error)) {
        return null;
      }

      throw error;
    }
  }

  async release(lease: ScanLease): Promise<void> {
    if (lease.sourceBindingId !== undefined || lease.sourceAdmissionId !== undefined) {
      if (lease.sourceBindingId === undefined || lease.sourceAdmissionId === undefined) {
        throw new Error('Incomplete source admission handle');
      }
      const sourceBindingId = lease.sourceBindingId, sourceAdmissionId = lease.sourceAdmissionId;
      await withPrismaWriteRetry(() => withSourceAdmissionTransaction(this.prisma, async (transaction) => {
        const job = await transaction.scanLeaseEntry.deleteMany({ where: {
          tenantId: lease.tenantId, workspaceId: lease.workspaceId,
          scanJobId: lease.scanJobId, fencingToken: lease.fencingToken,
        } });
        const admission = await transaction.sourceScanAdmission.deleteMany({ where: {
          id: sourceAdmissionId, tenantId: lease.tenantId, workspaceId: lease.workspaceId,
          sourceBindingId, scanJobId: lease.scanJobId,
        } });
        if (admission.count !== 1 || job.count !== 1) throw new Error('Source admission release mismatch');
      }));
      return;
    }
    await withPrismaWriteRetry(() => this.prisma.scanLeaseEntry.deleteMany({
      where: {
        tenantId: lease.tenantId,
        workspaceId: lease.workspaceId,
        scanJobId: lease.scanJobId,
        fencingToken: lease.fencingToken,
      },
    }));
  }
}

const isUniqueLeaseConflict = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }

  const code = (error as { readonly code?: unknown }).code;

  if (code === 'P2002') {
    return true;
  }

  const message = error.message.toLowerCase();

  return message.includes('unique') || message.includes('duplicate key');
};
