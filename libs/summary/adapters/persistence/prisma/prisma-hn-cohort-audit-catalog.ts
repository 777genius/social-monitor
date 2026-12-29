import { createHash } from "node:crypto";
import { runWithTenantDatabaseAccess } from "@social-monitor/platform-persistence";
import { DomainError, type JsonObject } from "@social-monitor/shared-kernel";
import type { HnCohortAuditCatalog, HnCohortAuditQuery, HnCohortProjectionIdentity } from "../../../application/contracts/hn-cohort-audit";
import { aggregateHnCohortAudit, type HnCohortAuditReport, type HnCohortObservation } from "../../../domain/hn-cohort-audit";
import type { ReaderPostsSqlClient } from "./prisma-reader-post-catalog";

type SourceRow = {
  id: string; provider_item_id: string; source_binding_id: string; published_at: string;
  canonical_url: string; metadata: JsonObject; row_bytes: string; total_bytes: string;
};
type FeedRow = {
  id: string; source_item_id: string; source_binding_id: string; provider_key: string;
  status: string; dedupe_key: string; row_bytes: string; total_bytes: string;
};
const MAX_BYTES = 16 * 1024 * 1024;
const unavailable = () => new DomainError("external.dependency_unavailable", "HN cohort audit is unavailable");
const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const bounded = (rows: readonly { total_bytes: string }[], limit: number) => {
  if (rows.length > limit || rows.some(row => !Number.isSafeInteger(Number(row.total_bytes)) ||
    Number(row.total_bytes) < 0 || Number(row.total_bytes) > MAX_BYTES)) throw unavailable();
  return Number(rows[0]?.total_bytes ?? 0);
};

/** Scoped observational read. SELECT failures and resource overflows never become zero counts. */
export class PrismaHnCohortAuditCatalog implements HnCohortAuditCatalog {
  constructor(private readonly client: ReaderPostsSqlClient, private readonly identity: HnCohortProjectionIdentity) {}

  async audit(query: HnCohortAuditQuery): Promise<HnCohortAuditReport> {
    return this.client.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY, DEFERRABLE");
      return runWithTenantDatabaseAccess(query, async () => {
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5000ms'");
        await tx.$executeRawUnsafe("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)", query.tenantId, query.workspaceId);
        const scope = (await tx.$queryRawUnsafe<{
          observed_at: string; config_text: string | null; config_bytes: number | null;
        }[]>(`
          SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
            CASE WHEN octet_length(b.config::text)<=65536 THEN b.config::text END AS config_text,
            octet_length(b.config::text) AS config_bytes
          FROM (SELECT 1) snapshot
          LEFT JOIN source_bindings b ON b.tenant_id=$1::uuid AND b.workspace_id=$2::uuid
            AND b.id=$4::uuid AND b.interest_id=$3::uuid AND b.status='ENABLED' AND b.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM source_catalog_entries c WHERE c.id=b.source_catalog_entry_id AND c.provider_key='hacker-news')
            AND EXISTS (SELECT 1 FROM scan_policies p WHERE p.tenant_id=b.tenant_id AND p.workspace_id=b.workspace_id
              AND p.source_binding_id=b.id AND p.id=$5::uuid)
            AND EXISTS (SELECT 1 FROM interests i WHERE i.tenant_id=b.tenant_id AND i.workspace_id=b.workspace_id
              AND i.id=b.interest_id AND i.status='ENABLED' AND i.deleted_at IS NULL)
            AND EXISTS (SELECT 1 FROM workspaces w JOIN tenants t ON t.id=w.tenant_id
              WHERE w.id=b.workspace_id AND w.tenant_id=b.tenant_id AND w.deleted_at IS NULL AND t.deleted_at IS NULL)`,
        query.tenantId, query.workspaceId, query.interestId, query.sourceBindingId, query.scanPolicyId))[0];
        if (scope === undefined || !Number.isFinite(Date.parse(scope.observed_at)) ||
            (scope.config_bytes !== null && scope.config_bytes > 65536)) throw unavailable();
        const configSha256 = scope.config_text === null ? null : createHash("sha256").update(scope.config_text).digest("hex");
        const binding: HnCohortAuditReport["binding"] = { state: configSha256 === null ? "unavailable" : "current",
          configDigestEncoding: "postgres-jsonb-text.v1", configSha256,
          matchesExpectedConfig: configSha256 === null ? null : configSha256 === query.expectedBindingConfigSha256 };
        const archiveKeys = query.candidates.map(candidate => this.identity.archiveKey(candidate, query.sourceBindingId));
        if (archiveKeys.some(key => bytes(key) > 8192)) throw unavailable();
        const sources = scope.config_text === null ? [] : await tx.$queryRawUnsafe<SourceRow[]>(`
          WITH matches AS MATERIALIZED (
            SELECT id::text,provider_item_id,source_binding_id::text,
              to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_at,
              canonical_url,metadata,
              (octet_length(canonical_url)::bigint+octet_length(metadata::text)+octet_length(provider_item_id)) AS row_bytes
            FROM source_items WHERE tenant_id=$1::uuid AND workspace_id=$2::uuid
              AND provider_key='hacker-news' AND provider_item_id=ANY($3::text[])
            ORDER BY id LIMIT 201
          ), counted AS (SELECT matches.*,sum(row_bytes) OVER () AS total_bytes FROM matches)
          SELECT id,provider_item_id,source_binding_id,published_at,row_bytes::text,total_bytes::text,
            CASE WHEN total_bytes<=$4 AND octet_length(canonical_url)<=8192 THEN canonical_url ELSE '' END AS canonical_url,
            CASE WHEN total_bytes<=$4 AND octet_length(canonical_url)<=8192 THEN metadata ELSE NULL END AS metadata
          FROM counted`, query.tenantId, query.workspaceId, query.candidates.map(candidate => candidate.externalId), MAX_BYTES);
        const sourceBytes = bounded(sources, 200);
        if (sources.some(source => source.metadata === null || source.canonical_url === "")) throw unavailable();
        const currentKeys = new Map(sources.map(source => [source.id, this.identity.currentSourceKey({
          canonicalUrl: source.canonical_url, sourceBindingId: source.source_binding_id, metadata: source.metadata,
        })]));
        if ([...currentKeys.values()].some(key => bytes(key) > 8192)) throw unavailable();
        const keys = [...new Set([...archiveKeys, ...currentKeys.values()])];
        const feed = scope.config_text === null ? [] : await tx.$queryRawUnsafe<FeedRow[]>(`
          WITH matches AS MATERIALIZED (
            SELECT id::text,source_item_id::text,source_binding_id::text,provider_key,status::text,dedupe_key,
              (octet_length(dedupe_key)::bigint+octet_length(provider_key)+octet_length(status::text)+108) AS row_bytes
            FROM feed_items WHERE tenant_id=$1::uuid AND workspace_id=$2::uuid AND interest_id=$3::uuid
              AND (dedupe_key=ANY($4::text[]) OR source_item_id=ANY($5::uuid[]))
            ORDER BY id LIMIT 2001
          ), counted AS (SELECT matches.*,sum(row_bytes) OVER () AS total_bytes FROM matches)
          SELECT id,source_item_id,source_binding_id,provider_key,status,row_bytes::text,total_bytes::text,
            CASE WHEN total_bytes<=$6 AND octet_length(dedupe_key)<=8192 THEN dedupe_key ELSE '' END AS dedupe_key
          FROM counted`, query.tenantId, query.workspaceId, query.interestId, keys, sources.map(source => source.id), MAX_BYTES);
        const feedBytes = bounded(feed, 2000);
        if (sourceBytes + feedBytes + keys.reduce((sum, key) => sum + bytes(key), 0) > MAX_BYTES ||
            feed.some(row => row.dedupe_key === "")) throw unavailable();
        const observations = query.candidates.map((candidate, index): HnCohortObservation => {
          const matchingSources = sources.filter(source => source.provider_item_id === candidate.externalId);
          const source = matchingSources[0], archiveKey = archiveKeys[index]!;
          const candidateKeys = new Set([archiveKey, ...(source === undefined ? [] : [currentKeys.get(source.id)!])]);
          const keyRows = feed.filter(row => candidateKeys.has(row.dedupe_key));
          const links = source === undefined ? [] : feed.filter(row => row.source_item_id === source.id);
          const cohortKeyCollision = archiveKeys.filter(key => key === archiveKey).length > 1;
          const keyConflict = keyRows.some(row => row.source_item_id !== source?.id);
          return {
            // Tenant-interest uniqueness extends outside this caller's workspace authority.
            // A scoped empty key lookup cannot authorize later insertion.
            unknown: binding.matchesExpectedConfig !== true || matchingSources.length > 1 ||
              [...keyRows, ...links].some(row => !["VISIBLE", "HIDDEN", "TOMBSTONED"].includes(row.status)) ||
              (source === undefined && keyRows.length === 0 && !cohortKeyCollision),
            sourcePresent: source !== undefined, sourceOtherBinding: source !== undefined && source.source_binding_id !== query.sourceBindingId,
            visibleLink: links.some(row => row.status === "VISIBLE"), nonvisibleLink: links.some(row => row.status !== "VISIBLE"),
            tombstonedLink: links.some(row => row.status === "TOMBSTONED"), keyConflict,
            otherProviderKey: keyRows.some(row => row.provider_key !== "hacker-news"),
            otherBindingKey: [...keyRows, ...links].some(row => row.source_binding_id !== query.sourceBindingId),
            nonvisibleKey: keyRows.some(row => row.status !== "VISIBLE"), cohortKeyCollision,
            sourceOutsideWindow: source !== undefined && (Date.parse(source.published_at) < Date.parse(query.startedAt) || Date.parse(source.published_at) >= Date.parse(query.endedAt)),
            sourceDeletionFlag: source !== undefined && ["deleted", "dead", "banned"].some(key => String(source.metadata[key]) === "true"),
            noMatchingScopedKey: binding.state === "current" && keyRows.length === 0,
          };
        });
        return { ...aggregateHnCohortAudit(observations), observedAt: scope.observed_at,
          interestId: query.interestId, sourceBindingId: query.sourceBindingId, scanPolicyId: query.scanPolicyId,
          startedAt: query.startedAt, endedAt: query.endedAt, binding,
          coverage: { source: "caller_observations_not_upstream_attestation", feed: "selected_interest_all_row_statuses_within_workspace",
            outsideWorkspaceKeyCollisions: "unknown", visibleRowStatusIsBrowseEligibility: false, recoveryAuthorized: false } };
      });
    }, { isolationLevel: "Serializable", timeout: 10000, maxWait: 5000 });
  }
}
