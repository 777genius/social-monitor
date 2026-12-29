import { feedDedupeKeyForItem } from '@social-monitor/feed/adapters/persistence/feed-dedupe-key';
import { sanitizeFetchedSourceItem } from '@social-monitor/ingestion/features/execute-scan/scan-source-sanitization';
import type { FetchSourceItemsCommand, SourceFetcherPort } from '@social-monitor/ingestion/ports';
import type { XMissingScope } from './x-historical-missing-only';

type Candidate = Readonly<{ externalId: string; feedKey: string }>;
type Reader = { $queryRaw<T>(query: TemplateStringsArray, ...values: readonly unknown[]): Promise<T> };

/** Existing feeds are skipped; an existing source may repair a missing feed. */
export async function readExistingRedditIdentities(reader: Reader, scope: XMissingScope, candidates: readonly Candidate[]): Promise<readonly string[]> {
  if (scope.providerKey !== 'reddit') throw new Error('Reddit recovery requires Reddit scope');
  if (candidates.length === 0) return [];
  const rows = await reader.$queryRaw<readonly { external_id: string; exact_present: boolean; conflicting_feed: boolean }[]>`
    SELECT candidate."externalId" AS external_id,
      EXISTS (SELECT 1 FROM feed_items feed JOIN source_items source ON source.id=feed.source_item_id
        WHERE feed.tenant_id=${scope.tenantId}::uuid AND feed.workspace_id=${scope.workspaceId}::uuid
          AND feed.interest_id=${scope.interestId}::uuid AND feed.source_binding_id=${scope.sourceBindingId}::uuid
          AND feed.provider_key='reddit'
          AND source.tenant_id=feed.tenant_id AND source.workspace_id=feed.workspace_id
          AND source.source_binding_id=${scope.sourceBindingId}::uuid AND source.provider_key='reddit'
          AND source.provider_item_id=candidate."externalId") AS exact_present,
      EXISTS (SELECT 1 FROM feed_items feed
        WHERE feed.tenant_id=${scope.tenantId}::uuid AND feed.interest_id=${scope.interestId}::uuid
          AND feed.dedupe_key=candidate."feedKey"
          AND NOT EXISTS (SELECT 1 FROM source_items source
            WHERE source.id=feed.source_item_id AND source.tenant_id=feed.tenant_id
              AND source.workspace_id=feed.workspace_id AND feed.workspace_id=${scope.workspaceId}::uuid
              AND source.provider_key='reddit'
              AND source.source_binding_id=${scope.sourceBindingId}::uuid
              AND feed.source_binding_id=${scope.sourceBindingId}::uuid AND feed.provider_key='reddit'
              AND source.provider_item_id=candidate."externalId")) AS conflicting_feed
    FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb) AS candidate("externalId" text, "feedKey" text)`;
  if (rows.some(row => row.conflicting_feed)) throw new Error('Reddit recovery feed identity conflicts with another source');
  return rows.filter(row => row.exact_present).map(row => row.external_id);
}

export class RedditHistoricalMissingOnlyFetcher implements SourceFetcherPort {
  readonly skippedByScan = new Map<string, number>();
  constructor(private readonly delegate: SourceFetcherPort, private readonly targets: readonly XMissingScope[],
    private readonly lookup: (scope: XMissingScope, candidates: readonly Candidate[]) => Promise<readonly string[]>) {}

  async fetch(command: FetchSourceItemsCommand) {
    const matches = this.targets.filter(t => t.providerKey === 'reddit' && t.tenantId === command.tenantId &&
      t.workspaceId === command.workspaceId && t.sourceBindingId === command.sourceBindingId);
    if (command.providerKey !== 'reddit' || matches.length !== 1) throw new Error('Reddit recovery requires an unambiguous scoped binding');
    const result = await this.delegate.fetch(command);
    if ((result.conversationUnits?.length ?? 0) > 0) throw new Error('Reddit recovery refuses conversation mutations');
    const items = result.items.map(sanitizeFetchedSourceItem);
    const candidates = items.map(item => ({ externalId: item.externalId,
      feedKey: feedDedupeKeyForItem({ canonicalUrl: item.canonicalUrl, sourceBindingId: command.sourceBindingId, providerMetadata: item.metadata }) }));
    if (new Set(candidates.map(c => c.externalId)).size !== candidates.length ||
        new Set(candidates.map(c => c.feedKey)).size !== candidates.length) throw new Error('Reddit recovery received duplicate identities');
    const existing = new Set(await this.lookup(matches[0]!, candidates));
    if ([...existing].some(id => !candidates.some(c => c.externalId === id))) throw new Error('Reddit lookup returned an unrequested identity');
    const missing = items.filter(item => !existing.has(item.externalId));
    this.skippedByScan.set(command.scanJobId, items.length - missing.length);
    return { items: missing, ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
      ...(result.telemetry === undefined ? {} : { telemetry: result.telemetry }) };
  }
}
