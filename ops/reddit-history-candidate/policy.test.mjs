import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historicalRedditCandidate, historicalRedditPasses } from './policy.mjs';

test('admits only the eight closed UTC days, with Reddit-only partial scope', () => {
  for (let day = 19; day <= 26; day++) {
    const result = historicalRedditCandidate(`2026-12-${day}`, new Date('2026-12-28T00:00:00Z'));
    assert.deepEqual(result.providerKeys, ['reddit']);
    assert.equal(result.coverage, 'BEST_EFFORT_PARTIAL');
    assert.equal(result.searchSort, 'new');
    assert.equal(result.searchTime, 'month');
    assert.equal(result.topTime, 'month');
    assert.equal(Date.parse(result.endExclusive) - Date.parse(result.startInclusive), 86_400_000);
  }
});

test('changes only configured Reddit lanes, keeps scope and bounds, and does not mutate inputs', () => {
  const candidate = historicalRedditCandidate('2026-12-19', new Date('2026-12-28T00:00:00Z'));
  const passes = Object.freeze([
    Object.freeze({ mode: 'listing', subreddit: 'example', listing: 'top', topTime: 'day', maxItems: 8 }),
    Object.freeze({ mode: 'search', query: 'example query', searchTime: 'week', maxItems: 3 }),
  ]);
  const result = historicalRedditPasses(candidate, passes);
  assert.deepEqual(result.map(p => [p.mode, p.listing, p.topTime, p.searchSort, p.searchTime, p.maxItems]), [
    ['listing', 'top', 'month', undefined, undefined, 8],
    ['listing', 'new', undefined, undefined, undefined, 8],
    ['search', undefined, undefined, 'new', 'month', 3],
  ]);
  assert.equal(passes[0].topTime, 'day');
  assert.throws(() => historicalRedditPasses({ ...candidate, providerKeys: ['reddit', 'x-twitter'] }, passes));
  assert.throws(() => historicalRedditPasses(candidate, [{ mode: 'unknown' }]));
  assert.throws(() => historicalRedditPasses(candidate, Array(25).fill(passes[0])));
});

test('rejects outside days and open or invalid clocks', () => {
  for (const day of ['2026-12-18', '2026-12-27', '2026-12-019', '2027-12-19']) {
    assert.throws(() => historicalRedditCandidate(day, new Date('2026-12-28T00:00:00Z')));
  }
  assert.throws(() => historicalRedditCandidate('2026-12-26', new Date('2026-12-26T23:59:59Z')));
  assert.throws(() => historicalRedditCandidate('2026-12-26', new Date('invalid')));
});

test('does not add a duplicate new listing already present later', () => {
  const candidate = historicalRedditCandidate('2026-12-19', new Date('2026-12-28T00:00:00Z'));
  const passes = [
    { mode: 'listing', subreddit: 'Example', listing: 'top', topTime: 'day', maxItems: 4 },
    { mode: 'listing', subreddit: 'example', listing: 'new', maxItems: 3 },
  ];
  assert.deepEqual(historicalRedditPasses(candidate, passes), [
    { ...passes[0], topTime: 'month' }, passes[1],
  ]);
});
