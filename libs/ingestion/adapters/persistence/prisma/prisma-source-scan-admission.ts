import type { PrismaIngestionClient } from './prisma-ingestion-client';

export type SourceScanAdmissionTransaction = Pick<PrismaIngestionClient, 'scanLeaseEntry' | '$queryRaw'> & {
  readonly sourceScanAdmission: {
    create(args: { readonly data: {
      readonly id: string; readonly tenantId: string; readonly workspaceId: string;
      readonly sourceBindingId: string; readonly providerKey: string; readonly scanJobId: string; readonly acquiredAt: Date;
    } }): Promise<unknown>;
    deleteMany(args: { readonly where: {
      readonly id: string; readonly tenantId: string; readonly workspaceId: string;
      readonly sourceBindingId: string; readonly scanJobId: string;
    } }): Promise<{ readonly count: number }>;
  };
};

type TransactionalClient = {
  $transaction<T>(operation: (transaction: SourceScanAdmissionTransaction) => Promise<T>,
    options: { readonly isolationLevel: 'Serializable' }): Promise<T>;
};

/** Fail closed if a source-scoped admission cannot share a DB transaction. */
export const withSourceAdmissionTransaction = <T>(prisma: PrismaIngestionClient,
  operation: (transaction: SourceScanAdmissionTransaction) => Promise<T>): Promise<T> => {
  const transaction = (prisma as unknown as Partial<TransactionalClient>).$transaction;
  if (typeof transaction !== 'function') throw new Error('Source admission requires a database transaction');
  return transaction.call(prisma, operation, { isolationLevel: 'Serializable' }) as Promise<T>;
};
