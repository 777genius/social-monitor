import { createHash } from 'node:crypto';
import type { SourceFetcherPort } from '@social-monitor/ingestion/ports';
import { RedditHistoricalMissingOnlyFetcher, readExistingRedditIdentities } from './reddit-historical-missing-only';
import type { RedditOAuthPreparedPlan } from './reddit-oauth-prepared-plan';

type Reader = Parameters<typeof readExistingRedditIdentities>[0];
/** Existing missing-only lookup; this is not a native admission or writer. */
export function redditOAuthPreparedFetcher(plan: RedditOAuthPreparedPlan, reader: Reader): SourceFetcherPort {
  const { planSha256, ...unsigned } = plan;
  if (createHash('sha256').update(JSON.stringify(unsigned)).digest('hex') !== planSha256) throw new Error('Prepared Reddit plan changed');
  const items=structuredClone(plan.items), scope={...plan.scope};
  const delegate: SourceFetcherPort = { fetch: async command => {
    if (command.tenantId!==scope.tenantId || command.workspaceId!==scope.workspaceId ||
      command.sourceBindingId!==scope.sourceBindingId || command.providerKey!=='reddit' || command.cursor!==undefined) {
      throw new Error('Prepared Reddit scope changed');
    }
    return { items:structuredClone(items) };
  } };
  return new RedditHistoricalMissingOnlyFetcher(delegate,[scope],(s,c)=>readExistingRedditIdentities(reader,s,c));
}
