import type { AlgoliaHit, AlgoliaSearchResponse } from './hacker-news-algolia-contracts';
import { hasExhaustiveHitCount } from './hacker-news-algolia-policy';

const historicalPageSize = 100;
const historicalPageCeiling = 10;
const historicalRequestBudget = 512;
export const historicalDurationBudgetMs = 120_000; // below the worker's 300s scan lease

/** Recursively split crowded Algolia result windows until page completeness is provable. */
export async function searchCompleteHackerNewsWindow(
  baseUrl: URL,
  from: Date,
  to: Date,
  fetchJson: (url: string, signal?: AbortSignal) => Promise<AlgoliaSearchResponse>,
  scanDeadline?: AbortSignal,
): Promise<readonly AlgoliaHit[]> {
  const startSecond = Math.ceil(from.getTime() / 1000);
  const endSecond = Math.ceil(to.getTime() / 1000);
  if (!Number.isSafeInteger(startSecond) || !Number.isSafeInteger(endSecond)) {
    throw new Error('Hacker News historical search incomplete: invalid time window');
  }
  if (startSecond >= endSecond) return [];
  let requests = 0;
  let nonExhaustiveSplits = 0;
  const deadline = scanDeadline ?? AbortSignal.timeout(historicalDurationBudgetMs);
  const fetchPage = async (url: URL): Promise<AlgoliaSearchResponse> => {
    if (deadline.aborted) {
      throw new Error('Hacker News historical search incomplete: duration budget exhausted');
    }
    if (requests >= historicalRequestBudget) {
      throw new Error('Hacker News historical search incomplete: request budget exhausted');
    }
    requests += 1;
    try {
      const response = await fetchJson(url.toString(), deadline);
      if (deadline.aborted) {
        throw new Error('Hacker News historical search incomplete: duration budget exhausted');
      }
      return response;
    } catch (error) {
      if (deadline.aborted) {
        throw new Error('Hacker News historical search incomplete: duration budget exhausted');
      }
      throw error;
    }
  };
  const searchInterval = async (start: number, end: number): Promise<readonly AlgoliaHit[]> => {
    const url = new URL(baseUrl);
    url.searchParams.set('numericFilters', `created_at_i>${start - 1},created_at_i<${end}`);
    url.searchParams.set('hitsPerPage', String(historicalPageSize));
    url.searchParams.set('page', '0');
    const first = await fetchPage(url);
    const count = first.nbHits;
    const pages = first.nbPages;
    if (!Number.isSafeInteger(count) || count === undefined || count < 0 ||
        !Number.isSafeInteger(pages) || pages === undefined || pages < 0 || first.page !== 0 ||
        !Array.isArray(first.hits)) {
      throw new Error('Hacker News historical search incomplete: unknown Algolia coverage');
    }
    const explicitlyNonExhaustive = first.exhaustiveNbHits === false && first.exhaustive?.nbHits === false;
    if (!explicitlyNonExhaustive && !hasExhaustiveHitCount(first)) {
      throw new Error('Hacker News historical search incomplete: unknown Algolia coverage');
    }
    if (explicitlyNonExhaustive && ++nonExhaustiveSplits > 16) {
      throw new Error('Hacker News historical search incomplete: unknown Algolia coverage');
    }
    if (count > historicalPageSize * historicalPageCeiling || pages > historicalPageCeiling) {
      const middle = start + Math.floor((end - start) / 2);
      if (middle <= start || middle >= end) {
        throw new Error('Hacker News historical search incomplete: provider pagination ceiling');
      }
      return [...await searchInterval(start, middle), ...await searchInterval(middle, end)];
    }
    // Explicitly non-exhaustive estimates may become exhaustive on smaller
    // disjoint windows. Missing or conflicting flags remain a hard refusal.
    if (explicitlyNonExhaustive) {
      const middle = start + Math.floor((end - start) / 2);
      if (middle <= start || middle >= end) {
        throw new Error('Hacker News historical search incomplete: unknown Algolia coverage');
      }
      return [...await searchInterval(start, middle), ...await searchInterval(middle, end)];
    }
    if (!hasExhaustiveHitCount(first) || pages !== Math.ceil(count / historicalPageSize)) {
      throw new Error('Hacker News historical search incomplete: unknown Algolia coverage');
    }
    const hits = [...first.hits];
    for (let page = 1; page < pages; page += 1) {
      url.searchParams.set('page', String(page));
      const response = await fetchPage(url);
      if (!hasExhaustiveHitCount(response) || response.nbHits !== count || response.nbPages !== pages ||
          response.page !== page || !Array.isArray(response.hits)) {
        throw new Error('Hacker News historical search incomplete: inconsistent Algolia page');
      }
      hits.push(...response.hits);
    }
    if (hits.length !== count || new Set(hits.map((hit) => hit?.objectID)).size !== count ||
        hits.some((hit) => hit === null || typeof hit !== 'object' || typeof hit.objectID !== 'string' ||
          !/^[1-9][0-9]*$/u.test(hit.objectID) || !Number.isSafeInteger(Number(hit.objectID)) ||
          !Number.isInteger(hit.created_at_i) || hit.created_at_i! < start || hit.created_at_i! >= end)) {
      throw new Error('Hacker News historical search incomplete: missing, duplicate or unbounded hits');
    }
    return hits;
  };
  const result = await searchInterval(startSecond, endSecond);
  if (new Set(result.map((hit) => hit.objectID)).size !== result.length) {
    throw new Error('Hacker News historical search incomplete: missing, duplicate or unbounded hits');
  }
  return result;
}
