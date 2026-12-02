import { readerValueClassificationMetadata } from './reader-value-classification-metadata';
import type { JsonObject } from '@social-monitor/shared-kernel';
import { readReaderValueQuotedContext } from './reader-value-quoted-context';
import { ReaderValueInventoryByteCeilingExceeded,
  ReaderValueInventorySnapshotUnavailable,
  ReaderValueInventoryTimeCeilingExceeded,
  type ReaderValueInventory, type ReaderValueInventoryCursor,
  type ReaderValueInventoryItem, type ReaderValueInventorySnapshot,
  type ReaderValuePreparationInventory } from '../../application/contracts/reader-value-inventory';
import type { ReaderValueDiscoveryScope } from '../../application/contracts/reader-value-assessment-store';
import { assessmentReadSnapshot, assessmentTransaction, liveAssessmentScope,
  readerValueDatabaseTimedOut, type AssessmentSqlClient,
  type AssessmentSqlTransaction } from './assessment-sql';
import { readReaderValueCapture } from './reader-value-capture';
import { canonicalPostgresTimestamp } from './canonical-postgres-timestamp';

type InventoryRow = {
  readonly feed_item_id: string; readonly source_binding_id: string;
  readonly published_at: string; readonly observed_at: string; readonly interest_id: string;
  readonly source_item_id: string; readonly provider_key: string; readonly canonical_url: string;
  readonly source_updated_at: string;
  readonly title: string; readonly body: string; readonly query: string; readonly content_hash: string;
  readonly metadata: unknown; readonly provider_metadata: unknown; readonly binding_config: unknown;
  readonly engagement_observed_at: string | null;
};
type InventoryIdentityRow = {
  readonly feed_item_id: string; readonly source_item_id: string;
  readonly source_updated_at: string | null; readonly content_hash: string;
  readonly source_bytes: number | string | bigint;
};

export const READER_VALUE_INVENTORY_MAX_SOURCE_BYTES = 32 * 1024 * 1024;

export class PrismaReaderValueInventory implements ReaderValueInventory, ReaderValuePreparationInventory {
  constructor(private readonly client: AssessmentSqlClient) {}

  page(scope: ReaderValueDiscoveryScope, backfillFrom: string, cursor: ReaderValueInventoryCursor | undefined,
    limit: number, sourceByteBudget = READER_VALUE_INVENTORY_MAX_SOURCE_BYTES,
    exclusivePeriodEnd?: string):
    Promise<readonly ReaderValueInventoryItem[]> {
    validatePage(limit, sourceByteBudget);
    return assessmentTransaction(this.client, scope, (tx) => this.pageInTransaction(tx, scope,
      backfillFrom, cursor, limit, sourceByteBudget, exclusivePeriodEnd, false));
  }

  readSnapshot<T>(scope: ReaderValueDiscoveryScope,
    operation: (snapshot: ReaderValueInventorySnapshot) => Promise<T>,
    options: { readonly includeExpiredSources?: boolean } = {}): Promise<T> {
    return assessmentReadSnapshot(this.client, scope, async (tx) => {
      let active = true;
      const snapshot: ReaderValueInventorySnapshot = { page: async (
        backfillFrom, cursor, limit, sourceByteBudget = READER_VALUE_INVENTORY_MAX_SOURCE_BYTES,
        exclusivePeriodEnd,
      ) => {
        if (!active) throw new Error('Reader value inventory snapshot is closed');
        validatePage(limit, sourceByteBudget);
        // Workspace preparation opts into complete retention visibility so
        // ensure() can reuse a pin or fail explicitly. Interest V3 and ordinary
        // discovery retain their existing inventory policy.
        return this.pageInTransaction(tx, scope, backfillFrom, cursor, limit,
          sourceByteBudget, exclusivePeriodEnd,
          options.includeExpiredSources === true);
      } };
      try {
        return await operation(snapshot);
      } finally {
        active = false;
      }
    }, 120_000).catch((error: unknown) => {
      if (readerValueDatabaseTimedOut(error)) {
        throw new ReaderValueInventoryTimeCeilingExceeded();
      }
      throw error;
    });
  }

  private async pageInTransaction(tx: AssessmentSqlTransaction, scope: ReaderValueDiscoveryScope,
    backfillFrom: string, cursor: ReaderValueInventoryCursor | undefined, limit: number,
    sourceByteBudget: number, exclusivePeriodEnd: string | undefined,
    includeExpiredForPreparation: boolean): Promise<readonly ReaderValueInventoryItem[]> {
      // Preflight only bounded identities, versions and database byte lengths. A
      // rejected page never transfers a source body into the application process.
      // Keep source lookup dependent on the ordered feed traversal. OFFSET 0
      // prevents join flattening from scanning/sorting the full live inventory
      // before each keyset page; it does not discard or limit source rows.
      const identities = await tx.$queryRawUnsafe<InventoryIdentityRow[]>(`SELECT
        f.id::text AS feed_item_id,s.id::text AS source_item_id,
        s.content_updated_at::text AS source_updated_at,s.content_hash,
        (octet_length(s.title)+octet_length(s.body)+CASE WHEN f.provider_key='telegram' THEN octet_length((COALESCE((SELECT jsonb_object_agg(k,b.config->k) FROM (VALUES ('channel'),('query'),('url')) AS keys(k) WHERE b.config ? k),'{}'::jsonb))::text) ELSE 0 END)::bigint AS source_bytes
        FROM feed_items f
        JOIN LATERAL (SELECT s.* FROM source_items s WHERE s.tenant_id=f.tenant_id
          AND s.workspace_id=f.workspace_id AND s.id=f.source_item_id
          AND s.provider_key=f.provider_key OFFSET 0) s ON true
        JOIN interests i ON i.tenant_id=f.tenant_id AND i.workspace_id=f.workspace_id AND i.id=f.interest_id
        JOIN source_bindings b ON b.tenant_id=f.tenant_id AND b.workspace_id=f.workspace_id AND b.id=f.source_binding_id
          AND b.interest_id=f.interest_id AND b.status='ENABLED' AND b.deleted_at IS NULL
        JOIN source_catalog_entries c ON c.id=b.source_catalog_entry_id AND c.provider_key=f.provider_key
        CROSS JOIN LATERAL (SELECT f.tenant_id,f.workspace_id,f.interest_id,f.source_item_id) a
        WHERE f.tenant_id=$1::uuid AND f.workspace_id=$2::uuid AND f.status='VISIBLE'
          AND f.interest_id=$3::uuid
          AND f.published_at >= $4::timestamptz AND f.published_at <= clock_timestamp()
          AND ($8::timestamptz IS NULL OR f.published_at < $8::timestamptz)
          AND ($9::boolean OR s.created_at+interval '180 days'>clock_timestamp())
          AND ${liveAssessmentScope}
          AND ($5::timestamptz IS NULL OR (f.published_at,f.id)>($5::timestamptz,$6::uuid))
        ORDER BY f.published_at,f.id LIMIT $7`,scope.tenantId,scope.workspaceId,
      scope.interestId,backfillFrom,cursor?.publishedAt ?? null,cursor?.feedItemId ?? null,limit,
      exclusivePeriodEnd ?? null,includeExpiredForPreparation);
      // Every eligible visible row must have a revision clock. Otherwise
      // discovery could complete a sweep without it, and either preparation
      // path could publish an incomplete inventory as no signal.
      if (identities.some((row) => row.source_updated_at === null)) {
        throw new ReaderValueInventorySnapshotUnavailable();
      }
      const bytes = identities.reduce((sum, row) => sum + Number(row.source_bytes), 0);
      if (!Number.isSafeInteger(bytes) || bytes > sourceByteBudget) {
        throw new ReaderValueInventoryByteCeilingExceeded();
      }
      if (identities.length === 0) return [];
      const requested = identities.map((row, ordinal) => ({ ...row,
        source_bytes: undefined, ordinal }));
      // The materialization statement is pinned to the exact identity/revision
      // selected above and repeats every live tenant/workspace/interest guard.
      const rows = await tx.$queryRawUnsafe<InventoryRow[]>(`WITH requested AS (
        SELECT * FROM jsonb_to_recordset($7::jsonb) AS r(feed_item_id uuid,
          source_item_id uuid,source_updated_at timestamptz,content_hash text,ordinal integer))
        SELECT f.id::text AS feed_item_id,
        f.source_binding_id::text AS source_binding_id,f.published_at::text AS published_at,
        f.observed_at::text AS observed_at,f.interest_id::text,s.id::text AS source_item_id,
        s.provider_key,s.canonical_url,s.title,s.body,s.content_updated_at::text AS source_updated_at,
        i.query,s.content_hash,s.metadata,f.provider_metadata,
        CASE WHEN f.provider_key='telegram' THEN COALESCE((SELECT jsonb_object_agg(k,b.config->k) FROM (VALUES ('channel'),('query'),('url')) AS keys(k) WHERE b.config ? k),'{}'::jsonb) ELSE '{}'::jsonb END AS binding_config,
        COALESCE(e.last_observed_at,f.observed_at)::text AS engagement_observed_at
        FROM requested r JOIN feed_items f ON f.id=r.feed_item_id
        JOIN source_items s ON s.tenant_id=f.tenant_id AND s.workspace_id=f.workspace_id AND s.id=f.source_item_id
          AND s.provider_key=f.provider_key AND s.id=r.source_item_id
          AND s.content_updated_at=r.source_updated_at AND s.content_hash=r.content_hash
        -- One current snapshot per source item, read in the same statement as
        -- provider_metadata. Without a snapshot, the feed observation time is a
        -- lower bound: the frozen metrics were captured no earlier than it.
        LEFT JOIN source_item_engagement_snapshots e ON e.tenant_id=s.tenant_id
          AND e.workspace_id=s.workspace_id AND e.source_item_id=s.id
          AND e.provider_key=s.provider_key
        JOIN interests i ON i.tenant_id=f.tenant_id AND i.workspace_id=f.workspace_id AND i.id=f.interest_id
        JOIN source_bindings b ON b.tenant_id=f.tenant_id AND b.workspace_id=f.workspace_id AND b.id=f.source_binding_id
          AND b.interest_id=f.interest_id AND b.status='ENABLED' AND b.deleted_at IS NULL
        JOIN source_catalog_entries c ON c.id=b.source_catalog_entry_id AND c.provider_key=f.provider_key
        CROSS JOIN LATERAL (SELECT f.tenant_id,f.workspace_id,f.interest_id,f.source_item_id) a
        WHERE f.tenant_id=$1::uuid AND f.workspace_id=$2::uuid AND f.status='VISIBLE'
          AND f.interest_id=$3::uuid
          AND s.content_updated_at IS NOT NULL
          AND f.published_at >= $4::timestamptz AND f.published_at <= clock_timestamp()
          AND ($8::timestamptz IS NULL OR f.published_at < $8::timestamptz)
          AND ($9::boolean OR s.created_at+interval '180 days'>clock_timestamp())
          AND ${liveAssessmentScope}
          AND ($5::timestamptz IS NULL OR (f.published_at,f.id)>($5::timestamptz,$6::uuid))
        ORDER BY r.ordinal`,scope.tenantId,scope.workspaceId,
      scope.interestId,backfillFrom,cursor?.publishedAt ?? null,cursor?.feedItemId ?? null,
      JSON.stringify(requested),exclusivePeriodEnd ?? null,
      includeExpiredForPreparation);
      if (rows.length !== identities.length) {
        throw new Error('Reader value inventory changed during materialization');
      }
      return rows.map((row) => {
        const metadata = metadataRecord(row.metadata);
        const providerMetadata = metadataRecord(row.provider_metadata);
        return {
          cursor: { publishedAt: canonicalPostgresTimestamp(row.published_at),
            feedItemId: row.feed_item_id },
          sourceBindingId: row.source_binding_id,
          observedAt: canonicalPostgresTimestamp(row.observed_at),
          sourceUpdatedAt: canonicalPostgresTimestamp(row.source_updated_at),
          sourceRevisionKey: row.content_hash,
          metadata: readerValueClassificationMetadata(row.provider_key, metadata, providerMetadata, row.canonical_url, metadataRecord(row.binding_config)),
          engagementObservedAt: typeof row.engagement_observed_at === "string"
            ? canonicalPostgresTimestamp(row.engagement_observed_at) : null,
          source: { ...scope, interestId: row.interest_id, sourceItemId: row.source_item_id,
            providerKey: row.provider_key, canonicalUrl: row.canonical_url, title: row.title, body: row.body,
            ...readReaderValueQuotedContext(metadata, providerMetadata, row.canonical_url),
            interest: row.query, ...readReaderValueCapture(metadata, row.provider_key, row.title, row.body,
              { sourceItemId: row.source_item_id, canonicalUrl: row.canonical_url }) },
        };
      });
  }
}

function validatePage(limit: number, sourceByteBudget: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw new Error('Reader value inventory page limit is 25');
  }
  if (!Number.isSafeInteger(sourceByteBudget) || sourceByteBudget < 0 ||
      sourceByteBudget > READER_VALUE_INVENTORY_MAX_SOURCE_BYTES) {
    throw new Error('Reader value inventory source byte budget is invalid');
  }
}

/** Nullable/legacy JSON is an unsupported kind, never a pagination failure. */
function metadataRecord(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}
