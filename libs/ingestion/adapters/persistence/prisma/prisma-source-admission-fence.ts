import type { TenantId, WorkspaceId } from '@social-monitor/shared-kernel';
import type { PrismaIngestionClient } from './prisma-ingestion-client';

export type SourceAdmissionScope = { readonly tenantId: TenantId; readonly workspaceId: WorkspaceId;
  readonly sourceBindingId: string; readonly providerKey: string };
export type SourceAdmissionHandle = { readonly scanJobId: string; readonly admissionId?: string };

/** The caller must retain the surrounding transaction until all guarded writes commit. */
export async function lockSourceAdmission(transaction: PrismaIngestionClient, scope: SourceAdmissionScope,
  handle: SourceAdmissionHandle): Promise<boolean> {
  if (!handle.admissionId || !handle.scanJobId || !scope.sourceBindingId || !scope.providerKey) return false;
  const rows = await transaction.$queryRaw<readonly { id: string }[]>`
    SELECT "id" FROM public."source_scan_admissions"
    WHERE "id" = ${handle.admissionId}::uuid AND "tenant_id" = ${scope.tenantId}::uuid
      AND "workspace_id" = ${scope.workspaceId}::uuid AND "source_binding_id" = ${scope.sourceBindingId}::uuid
      AND "provider_key" = ${scope.providerKey} AND "scan_job_id" = ${handle.scanJobId}::uuid
    FOR SHARE
  `;
  return rows.length === 1;
}
