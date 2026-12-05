import { runWithTenantDatabaseAccess } from "@social-monitor/platform-persistence";

import type { PreliminaryPublicationDiscoveryCandidates, PreliminaryPublicationDiscoveryScope } from
  "../../../application/contracts/preliminary-publication-discovery";
import type { PreliminaryPreviewSqlClient } from "./prisma-preliminary-summary-preview-sources";
import { preliminaryUuid } from "./preliminary-publication-sql";

/** Uses the existing API role/RLS, with no new database capabilities. This
 * inventory is internal and never establishes publication readability. */
export class PrismaPreliminaryPublicationDiscoveryCandidates implements PreliminaryPublicationDiscoveryCandidates {
  constructor(private readonly client: PreliminaryPreviewSqlClient) {}

  async read(input: PreliminaryPublicationDiscoveryScope): ReturnType<PreliminaryPublicationDiscoveryCandidates["read"]> {
    const scope = Object.freeze({ tenantId: input.tenantId, workspaceId: input.workspaceId });
    if (!preliminaryUuid(scope.tenantId) || !preliminaryUuid(scope.workspaceId)) return { status: "unavailable" };
    try {
      return await runWithTenantDatabaseAccess(scope, () => this.client.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY, DEFERRABLE");
        await tx.$executeRawUnsafe(
          "SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)",
          scope.tenantId, scope.workspaceId,
        );
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5000ms'");
        const rows = await tx.$queryRawUnsafe<{ id: string }[]>(candidateSql, scope.tenantId, scope.workspaceId);
        if (rows.length > 21 || rows.some((row) => !preliminaryUuid(row.id))) return { status: "unavailable" as const };
        return { status: "available" as const, interestIds: Object.freeze(rows.map((row) => row.id)) };
      }, { isolationLevel: "Serializable", timeout: 10_000, maxWait: 5_000 }));
    } catch { return { status: "unavailable" }; }
  }
}

const candidateSql = `SELECT i.id::text AS id FROM public.interests i
  JOIN public.workspaces w ON w.id=i.workspace_id AND w.tenant_id=i.tenant_id AND w.deleted_at IS NULL
  JOIN public.tenants t ON t.id=i.tenant_id AND t.deleted_at IS NULL
  WHERE i.tenant_id=$1::uuid AND i.workspace_id=$2::uuid
    AND i.status='ENABLED' AND i.deleted_at IS NULL
    AND current_setting('social_monitor.tenant_id', true)=$1::text
    AND current_setting('social_monitor.workspace_id', true)=$2::text
    AND current_setting('social_monitor.system_access', true)='false'
  ORDER BY i.id ASC LIMIT 21`;
