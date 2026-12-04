import { runWithTenantDatabaseAccess, withPrismaWriteRetry } from "@social-monitor/platform-persistence";

import type { PreliminarySummaryScope } from "../../../application/contracts/preliminary-summary-preview-access";
import type { PreliminaryPublicationReceipt } from "../../../application/contracts/preliminary-summary-publication";
import type { PreliminarySourceTransaction } from "./prisma-preliminary-summary-preview-sources";

export type PreliminaryPublicationSqlClient = {
  $transaction<T>(operation: (tx: PreliminarySourceTransaction) => Promise<T>, options: {
    isolationLevel: "ReadCommitted"; timeout: number; maxWait: number;
  }): Promise<T>;
};

/** Fixed capabilities, never caller-provided SQL names. The qualified exception
 * to Serializable is required for a fresh post-lock admission snapshot. */
export function preliminaryPublicationCommand(client: PreliminaryPublicationSqlClient,
  scope: PreliminarySummaryScope, operation: "write" | "read", input: unknown): Promise<unknown> {
  const payload = JSON.stringify(input);
  return runWithTenantDatabaseAccess(scope, () => withPrismaWriteRetry(() => client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      "SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)",
      scope.tenantId, scope.workspaceId,
    );
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5000ms'");
    const rows = await tx.$queryRawUnsafe<{ result: unknown }[]>(operation === "write"
      ? "SELECT public.reader_preliminary_write($1::jsonb) AS result"
      : "SELECT public.reader_preliminary_read($1::jsonb) AS result", payload);
    if (rows.length !== 1) throw new Error("Invalid preliminary command response");
    return rows[0]!.result;
  }, { isolationLevel: "ReadCommitted", timeout: 10_000, maxWait: 5_000 })));
}

export const preliminaryUuid = (value: unknown): value is string => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

export function preliminaryScope(scope: PreliminarySummaryScope): PreliminarySummaryScope {
  const { tenantId, workspaceId, interestId } = scope;
  if (![tenantId, workspaceId, interestId].every(preliminaryUuid)) throw new Error("Invalid preliminary scope");
  return Object.freeze({ tenantId, workspaceId, interestId });
}

export const preliminaryRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function preliminaryReceipt(value: unknown): PreliminaryPublicationReceipt | null {
  if (!preliminaryRecord(value) || !preliminaryUuid(value.publicationId) ||
    typeof value.editionDigest !== "string" || !/^[0-9a-f]{64}$/u.test(value.editionDigest) ||
    value.provenance !== "editorially_prepared_preliminary") return null;
  return Object.freeze({ publicationId: value.publicationId, editionDigest: value.editionDigest,
    provenance: "editorially_prepared_preliminary" });
}
