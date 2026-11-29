import { feedDedupeKeyForItem } from '@social-monitor/feed/adapters/persistence/feed-dedupe-key';
import { sanitizeFetchedSourceItem } from '@social-monitor/ingestion/features/execute-scan/scan-source-sanitization';
import type { FetchSourceItemsCommand, FetchedSourceItem, SourceFetcherPort } from '@social-monitor/ingestion/ports';

export type XMissingScope = Readonly<{
  tenantId: string;
  workspaceId: string;
  sourceBindingId: string;
  interestId: string;
  providerKey: string;
}>;
type Candidate = Readonly<{ externalId: string; feedKey: string }>;
type ScopedLookup = (scope: XMissingScope, candidates: readonly Candidate[]) => Promise<readonly string[]>;
type RawReader = { $queryRaw<T>(query: TemplateStringsArray, ...values: readonly unknown[]): Promise<T> };

/** Suppress an existing feed, while allowing an existing source to repair a missing feed. */
export const readExistingXIdentities = async (
  reader: RawReader, scope: XMissingScope, candidates: readonly Candidate[],
): Promise<readonly string[]> => {
  if (candidates.length === 0) return [];
  const rows = await reader.$queryRaw<readonly { external_id: string }[]>`
    SELECT candidate."externalId" AS external_id FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb)
      AS candidate("externalId" text, "feedKey" text)
    WHERE EXISTS (
      SELECT 1 FROM feed_items feed
      WHERE feed.tenant_id=${scope.tenantId}::uuid AND feed.workspace_id=${scope.workspaceId}::uuid
        AND feed.interest_id=${scope.interestId}::uuid
        AND (feed.dedupe_key=candidate."feedKey" OR EXISTS (
          SELECT 1 FROM source_items source
          WHERE source.tenant_id=${scope.tenantId}::uuid AND source.workspace_id=${scope.workspaceId}::uuid
            AND source.provider_key=${scope.providerKey} AND source.provider_item_id=candidate."externalId"
            AND feed.workspace_id=source.workspace_id AND feed.source_item_id=source.id
        ))
    )`;
  return rows.map(row => row.external_id);
};

/** Suppress existing feeds before the missing-only persistence boundary. */
export class XMissingOnlyFetcher implements SourceFetcherPort {
  readonly skippedByScan = new Map<string, number>();
  constructor(
    private readonly delegate: SourceFetcherPort,
    private readonly targets: readonly XMissingScope[],
    private readonly lookup: ScopedLookup,
  ) {}

  async fetch(command: FetchSourceItemsCommand) {
    const matches = this.targets.filter(target => target.providerKey === 'x-twitter' &&
      target.tenantId === command.tenantId && target.workspaceId === command.workspaceId &&
      target.sourceBindingId === command.sourceBindingId);
    if (command.providerKey !== 'x-twitter' || matches.length !== 1) {
      throw new Error('Missing-only X collection requires an unambiguous scoped binding');
    }
    const result = await this.delegate.fetch(command);
    if ((result.conversationUnits?.length ?? 0) > 0) {
      throw new Error('Missing-only X collection cannot mutate conversation units');
    }
    const items = result.items.map(sanitizeFetchedSourceItem);
    const candidates = items.map((item): Candidate => ({
      externalId: item.externalId,
      feedKey: feedDedupeKeyForItem({ canonicalUrl: item.canonicalUrl,
        sourceBindingId: command.sourceBindingId, providerMetadata: item.metadata }),
    }));
    if (new Set(candidates.map(item => item.externalId)).size !== candidates.length ||
        new Set(candidates.map(item => item.feedKey)).size !== candidates.length) {
      throw new Error('Missing-only X collection received duplicate identities');
    }
    const existing = new Set(await this.lookup(matches[0]!, candidates));
    if ([...existing].some(id => !candidates.some(candidate => candidate.externalId === id))) {
      throw new Error('Missing-only X lookup returned an unrequested identity');
    }
    const missing: FetchedSourceItem[] = items.filter(item => !existing.has(item.externalId));
    this.skippedByScan.set(command.scanJobId, items.length - missing.length);
    // A historical window never advances the live cursor.
    return { items: missing, ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
      ...(result.telemetry === undefined ? {} : { telemetry: result.telemetry }) };
  }
}

/** A feed conflict must fail rather than update an existing projection. */
export function xInsertOnlyFeedTransaction<T extends { feedItem: object }>(transaction: T): T {
  const feedItem = new Proxy(transaction.feedItem, { get(target, property) {
    if (property === 'update' || property === 'updateMany' || property === 'delete' || property === 'deleteMany') {
      return () => { throw new Error('Missing-only X feed refuses existing rows'); };
    }
    if (property === 'upsert') return async (args: { create: unknown }) => {
      const create = Reflect.get(target, 'create') as ((args: { data: unknown }) => Promise<unknown>) | undefined;
      if (create === undefined) throw new Error('Missing-only X feed create unavailable');
      return create.call(target, { data: args.create });
    };
    return Reflect.get(target, property);
  } });
  return new Proxy(transaction, { get(target, property) {
    return property === 'feedItem' ? feedItem : Reflect.get(target, property);
  } });
}
