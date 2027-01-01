import type { ProjectFeedItemsCommand } from '@social-monitor/ingestion/ports';
import type { PrismaFeedClient } from './prisma-feed-client';

type AdmissionScope = Pick<ProjectFeedItemsCommand, 'tenantId' | 'workspaceId' | 'sourceBindingId' | 'providerKey' | 'scan'>;

/** The transaction must remain open through all guarded writes. */
export async function lockFeedScanAdmission(transaction: Pick<PrismaFeedClient, '$queryRaw'>, command: AdmissionScope): Promise<boolean> {
  const scan = command.scan;
  if (scan === undefined || !scan.admissionId || !scan.scanJobId || typeof transaction.$queryRaw !== 'function') return false;
  const rows = await transaction.$queryRaw<readonly { id: string }[]>`
    SELECT "id" FROM public."source_scan_admissions"
    WHERE "id" = ${scan.admissionId}::uuid AND "tenant_id" = ${command.tenantId}::uuid
      AND "workspace_id" = ${command.workspaceId}::uuid AND "source_binding_id" = ${command.sourceBindingId}::uuid
      AND "provider_key" = ${command.providerKey} AND "scan_job_id" = ${scan.scanJobId}::uuid
    FOR SHARE
  `;
  return rows.length === 1;
}
