import type { FetchSourceItemsResult } from '../../ports';
import { summarizeStagedFetch, validateStagedFetchEvidence } from './staged-fetch-evidence';

const result: FetchSourceItemsResult = {
  items: [{ externalId: 'item', canonicalUrl: 'https://example.test/', title: 'Fixture', body: 'Synthetic',
    publishedAt: new Date('2026-12-01T00:00:00Z') }],
  nextCursor: 'fixture-secret-value', warnings: ['fixture-secret-value'],
  telemetry: { targetItemCount: 5, collectedItemCount: 2, acceptedItemCount: 1, outsideWindowItemCount: 1,
    pageCount: 1, paginationDuplicateItemCount: 0, paginationStopReason: 'partial_retryable_failure',
    rateLimitEventCount: 1, collectionComplete: false, contentComplete: true, backfillPending: true },
};

describe('staged fetch evidence', () => {
  it('keeps only allowlisted aggregate facts and preserves partial provider signals', () => {
    const evidence = summarizeStagedFetch(result, true);
    expect(evidence).toMatchObject({ schemaVersion: 1, returnedItemCount: 1, conversationUnitCount: 0,
      hasBaseCursor: true, hasNextCursor: true, warningCount: 1, telemetryState: 'reported',
      telemetry: { collectionComplete: false, backfillPending: true, rateLimitEventCount: 1,
        paginationStopReason: 'partial_retryable_failure' } });
    expect(JSON.stringify(evidence)).not.toContain('fixture-secret-value');
    expect(validateStagedFetchEvidence(evidence, 1)).toEqual(evidence);
  });
  it('does not turn missing or inconsistent telemetry into a complete report', () => {
    expect(summarizeStagedFetch({ items: [] }, false)).toMatchObject({ telemetryState: 'absent', returnedItemCount: 0 });
    expect(summarizeStagedFetch({ ...result, telemetry: { ...result.telemetry!, acceptedItemCount: 9 } }, false))
      .toMatchObject({ telemetryState: 'invalid' });
    expect(summarizeStagedFetch({ ...result, telemetry: { ...result.telemetry!, rateLimitEventCount: -1 } }, false))
      .toMatchObject({ telemetryState: 'invalid' });
    expect(summarizeStagedFetch({ ...result, telemetry: { ...result.telemetry!, collectionComplete: true } }, false))
      .toMatchObject({ telemetryState: 'invalid' });
  });
  it('rejects unknown fields, malformed counts and a count smaller than the staged set', () => {
    const evidence = summarizeStagedFetch(result, true);
    expect(() => validateStagedFetchEvidence({ ...evidence, rawPayload: 'fixture' }, 1)).toThrow();
    expect(() => validateStagedFetchEvidence(evidence, 2)).toThrow();
    expect(() => validateStagedFetchEvidence({ ...evidence, warningCount: -1 }, 1)).toThrow();
    if (evidence.telemetryState !== 'reported') throw new Error('Expected synthetic telemetry');
    expect(() => validateStagedFetchEvidence({ ...evidence, telemetry: { ...evidence.telemetry, collectionComplete: true } }, 1)).toThrow();
    expect(validateStagedFetchEvidence(null, 0)).toBeNull();
  });
});
