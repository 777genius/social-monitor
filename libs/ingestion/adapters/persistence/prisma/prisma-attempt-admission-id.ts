import type { AcquireScanLeaseCommand } from '../../../ports';
import type { SourceScanAdmissionTransaction } from './prisma-source-scan-admission';

/** Experimental: requires the separately qualified attempt-bound DB policy.
 * This lookup alone is not a fence and must not be wired without that policy. */
export async function resolveAttemptAdmissionId(transaction: SourceScanAdmissionTransaction,
  command: AcquireScanLeaseCommand): Promise<string> {
  if (!command.sourceBindingId || !command.providerKey || !command.scanJobId) {
    throw new Error('Attempt admission scope is incomplete');
  }
  const rows = await transaction.$queryRaw<readonly { admission_id: string }[]>`
    SELECT public.source_expected_admission_id(${command.tenantId}::uuid,${command.workspaceId}::uuid,
      ${command.sourceBindingId}::uuid,${command.providerKey}::text,${command.scanJobId}::uuid) AS admission_id
  `;
  const id = rows.length === 1 ? rows[0]?.admission_id : undefined;
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('Attempt admission identity unavailable');
  }
  return id;
}
