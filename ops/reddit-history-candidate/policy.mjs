// Candidate policy only. This does not grant production writer authority.
const days = new Set(Array.from({ length: 8 }, (_, n) => `2026-12-${19 + n}`));

export function historicalRedditCandidate(day, now) {
  if (!days.has(day) || !(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error('invalid historical Reddit candidate');
  }
  const start = new Date(`${day}T00:00:00.000Z`);
  const end = new Date(start.getTime() + 86_400_000);
  if (end > now) throw new Error('target day is not closed');
  return Object.freeze({
    day,
    providerKeys: Object.freeze(['reddit']),
    startInclusive: start.toISOString(),
    endExclusive: end.toISOString(),
    coverage: 'BEST_EFFORT_PARTIAL',
    searchSort: 'new',
    searchTime: 'month',
    topTime: 'month',
  });
}

// Preserve configured scope and limits. One additional `new` listing per
// existing subreddit is bounded here; no subreddit or query is invented.
export function historicalRedditPasses(candidate, passes) {
  if (candidate?.coverage !== 'BEST_EFFORT_PARTIAL' ||
      candidate.providerKeys?.length !== 1 || candidate.providerKeys[0] !== 'reddit' ||
      !Array.isArray(passes) || passes.length < 1 || passes.length > 24) {
    throw new Error('invalid historical Reddit passes');
  }
  const result = [];
  const newSubreddits = new Set();
  const existingNew = new Set(passes.flatMap(pass =>
    pass?.mode === 'listing' && pass.listing === 'new' && typeof pass.subreddit === 'string'
      ? [pass.subreddit.toLowerCase()] : []));
  for (const pass of passes) {
    if (pass?.mode === 'search' && typeof pass.query === 'string' && pass.query.trim()) {
      result.push({ ...pass, searchSort: 'new', searchTime: 'month' });
    } else if (pass?.mode === 'listing' && typeof pass.subreddit === 'string' && pass.subreddit.trim()) {
      result.push(pass.listing === 'top' ? { ...pass, topTime: 'month' } : { ...pass });
      const key = pass.subreddit.toLowerCase();
      if (!newSubreddits.has(key) && !existingNew.has(key)) {
        newSubreddits.add(key);
        result.push({ ...pass, listing: 'new', topTime: undefined });
      }
    } else {
      throw new Error('invalid historical Reddit pass');
    }
  }
  return result;
}
