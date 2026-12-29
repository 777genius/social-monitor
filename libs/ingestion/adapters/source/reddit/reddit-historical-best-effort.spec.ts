import { historicalRedditPasses } from './reddit-historical-best-effort';
import type { RedditScanPass } from './reddit-source-support';

const window = {
  startInclusive: new Date('2026-12-19T00:00:00.000Z'),
  endExclusive: new Date('2026-12-20T00:00:00.000Z'),
  observedAt: new Date('2026-12-28T00:00:00.000Z'),
};
const passes: RedditScanPass[] = [
  { mode: 'listing', subreddit: 'example', listing: 'top', topTime: 'day', maxItems: 4 },
  { mode: 'search', query: 'example', searchTime: 'week', maxItems: 3 },
];

it('uses month and new without expanding subreddit, query, or per-pass caps', () => {
  expect(historicalRedditPasses(passes, window)).toEqual([
    { mode: 'listing', subreddit: 'example', listing: 'top', topTime: 'month', maxItems: 4 },
    { mode: 'listing', subreddit: 'example', listing: 'new', maxItems: 4 },
    { mode: 'search', query: 'example', searchSort: 'new', searchTime: 'month', maxItems: 3 },
  ]);
  expect(passes[0]).toMatchObject({ topTime: 'day' });
});

it('rejects wrong, open, and excessively broad scopes', () => {
  expect(() => historicalRedditPasses(passes, undefined)).toThrow();
  expect(() => historicalRedditPasses(passes, { ...window, observedAt: window.startInclusive })).toThrow();
  expect(() => historicalRedditPasses(passes, { ...window, startInclusive: new Date('2026-12-18T00:00:00Z') })).toThrow();
  expect(() => historicalRedditPasses(Array(25).fill(passes[0]), window)).toThrow();
});

it('does not add a duplicate new listing already present later in the configured passes', () => {
  const configured: RedditScanPass[] = [
    { mode: 'listing', subreddit: 'Example', listing: 'top', topTime: 'day', maxItems: 4 },
    { mode: 'listing', subreddit: 'example', listing: 'new', maxItems: 3 },
  ];
  expect(historicalRedditPasses(configured, window)).toEqual([
    { ...configured[0], topTime: 'month' }, configured[1],
  ]);
});
