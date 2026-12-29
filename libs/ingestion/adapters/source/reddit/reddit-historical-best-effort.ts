import type { RedditScanPass } from './reddit-source-support';
import type { TargetPublishedWindow } from './reddit-source-window-and-lanes';

/** A deliberately bounded, partial recovery; the normal provider path is unchanged. */
export function historicalRedditPasses(
  passes: readonly RedditScanPass[], window: TargetPublishedWindow | undefined,
): readonly RedditScanPass[] {
  const start = window?.startInclusive;
  const end = window?.endExclusive;
  const observed = window?.observedAt;
  if (start === undefined || end === undefined || observed === undefined ||
      !/^2026-12-(19|2[0-6])T00:00:00\.000Z$/.test(start.toISOString()) ||
      end.getTime() - start.getTime() !== 86_400_000 || end > observed ||
      passes.length < 1 || passes.length > 24) {
    throw new Error('Invalid bounded Reddit historical scope');
  }
  const result: RedditScanPass[] = [];
  const seen = new Set<string>();
  const existingNew = new Set(passes.flatMap((pass) =>
    pass.mode === 'listing' && pass.listing === 'new' ? [pass.subreddit.toLowerCase()] : []));
  for (const pass of passes) {
    if (pass.mode === 'search') {
      result.push({ ...pass, searchSort: 'new', searchTime: 'month' });
      continue;
    }
    result.push(pass.listing === 'top' ? { ...pass, topTime: 'month' } : pass);
    const key = pass.subreddit.toLowerCase();
    if (!seen.has(key) && !existingNew.has(key)) {
      seen.add(key);
      const { topTime: _topTime, ...rest } = pass;
      void _topTime;
      result.push({ ...rest, listing: 'new' });
    }
  }
  return result;
}
