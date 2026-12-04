import { runWithTenantDatabaseAccess } from "@social-monitor/platform-persistence";

import type {
  PreliminarySummaryPreviewAccess,
  PreliminarySummaryPreviewSources,
  PreliminarySummaryScope,
} from "../../../application/contracts/preliminary-summary-preview-access";
import type { PreliminarySummarySourceObservation } from
  "../../../domain/services/preliminary-summary-source-check";

export type PreliminarySourceTransaction = {
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T>(sql: string, ...values: unknown[]): Promise<T>;
};

export type PreliminaryPreviewSqlClient = {
  $transaction<T>(operation: (tx: PreliminarySourceTransaction) => Promise<T>, options: {
    isolationLevel: "Serializable"; timeout: number; maxWait: number;
  }): Promise<T>;
};

type SourceRow = {
  tenant_id: string; workspace_id: string; interest_id: string; feed_id: string;
  source_id: string; binding_id: string; source_tenant_id: string;
  source_workspace_id: string; source_binding_id: string; content_hash: string;
  canonical_url: string; published_at: string;
};

/** Read-only preview evidence. Authorization is required before calling this reader. */
export class PrismaPreliminarySummaryPreviewSources implements PreliminarySummaryPreviewSources {
  constructor(
    private readonly client: PreliminaryPreviewSqlClient,
    private readonly accessForTransaction: (tx: PreliminarySourceTransaction) => PreliminarySummaryPreviewAccess,
  ) {}

  async read(params: Readonly<{ actorId: string; scope: PreliminarySummaryScope; feedItemIds: readonly string[] }>):
    ReturnType<PreliminarySummaryPreviewSources["read"]> {
    try {
      const { actorId, scope, feedItemIds } = params;
      if (!validId(actorId)) return { status: "unavailable" };
      const { scope: frozenScope, feedItemIds: ids } = snapshotSourceRequest(scope, feedItemIds);
      return await this.client.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY, DEFERRABLE");
        return runWithTenantDatabaseAccess(frozenScope, async () => {
          await tx.$executeRawUnsafe(
            "SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)",
            frozenScope.tenantId, frozenScope.workspaceId,
          );
          await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5000ms'");
          const access = await this.accessForTransaction(tx).check({ actorId, scope: frozenScope });
          if (access !== "allowed") return { status: "unavailable" as const };
          const observations = await readPreliminarySourcesInTransaction(tx, {
            scope: frozenScope, feedItemIds: ids,
          });
          return { status: "available" as const, observations };
        });
      }, { isolationLevel: "Serializable", timeout: 10_000, maxWait: 5_000 });
    } catch {
      return { status: "unavailable" };
    }
  }
}

/**
 * Uses the caller's existing transaction and tenant database context. This
 * reads a snapshot only: it does not acquire writer, authorization or pause
 * fences and must not be treated as publication authority. A transaction
 * failure propagates so the caller cannot accidentally commit partial work.
 */
export async function readPreliminarySourcesInTransaction(
  tx: PreliminarySourceTransaction,
  input: Readonly<{ scope: PreliminarySummaryScope; feedItemIds: readonly string[] }>,
): Promise<readonly PreliminarySummarySourceObservation[]> {
  const { scope, feedItemIds } = snapshotSourceRequest(input.scope, input.feedItemIds);
  const rows = await tx.$queryRawUnsafe<SourceRow[]>(previewSourceSql,
    scope.tenantId, scope.workspaceId, scope.interestId, [...feedItemIds]);
  return rows.map(observation);
}

const validId = (id: unknown): id is string => typeof id === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id);

const snapshotSourceRequest = (scope: PreliminarySummaryScope, input: readonly string[]): Readonly<{
  scope: PreliminarySummaryScope; feedItemIds: readonly string[];
}> => {
  const { tenantId, workspaceId, interestId } = scope;
  if (!validId(tenantId) || !validId(workspaceId) || !validId(interestId) || !Array.isArray(input)) {
    throw new Error("Invalid preliminary source request");
  }
  const length = input.length;
  if (!Number.isSafeInteger(length) || length < 1 || length > 2_000) throw new Error("Invalid preliminary source request");
  const ids: string[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(input, index)) throw new Error("Invalid preliminary source request");
    const value = input[index];
    if (!validId(value)) throw new Error("Invalid preliminary source request");
    ids.push(value);
  }
  if (new Set(ids).size !== ids.length) throw new Error("Invalid preliminary source request");
  return Object.freeze({ scope: Object.freeze({ tenantId, workspaceId, interestId }), feedItemIds: Object.freeze(ids) });
};

const observation = (row: SourceRow): PreliminarySummarySourceObservation => ({
  tenantId: row.tenant_id, workspaceId: row.workspace_id, interestId: row.interest_id,
  feedItemId: row.feed_id, sourceItemId: row.source_id, sourceBindingId: row.binding_id,
  sourceTenantId: row.source_tenant_id, sourceWorkspaceId: row.source_workspace_id,
  sourceItemBindingId: row.source_binding_id, sourceRevisionSha256: row.content_hash,
  canonicalUrl: row.canonical_url, visibility: "visible", feedPublishedAt: row.published_at,
});

// Parameterized and bounded; exclusions deliberately mirror the live reader's
// scope and revocation conditions. No source body or provider payload is read.
const previewSourceSql = `SELECT * FROM public.reader_preliminary_sources($1::uuid,$2::uuid,$3::uuid,$4::uuid[])
  WHERE current_setting('social_monitor.tenant_id', true)=$1::text
    AND current_setting('social_monitor.workspace_id', true)=$2::text
    AND current_setting('social_monitor.system_access', true)='false'`;
