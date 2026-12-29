import { DomainError, err, ok } from '@social-monitor/shared-kernel';
import { ExecuteScanUseCase } from '@social-monitor/ingestion/features/execute-scan/execute-scan.use-case';
import { PrismaScanLeaseAdapter } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-scan-lease.adapter';
import { CircuitBreakerSourceFetcherAdapter } from '@social-monitor/ingestion/adapters/source/circuit-breaker-source-fetcher.adapter';
import { HttpReadabilityArticleContentExtractor } from '@social-monitor/ingestion/adapters/enrichment/http-readability-article-content-extractor';
import { executeCleanRealDayProviderAcquisition, runCleanRealDayProviderAcquisitionPlan, type CleanRealDaySourceBindingTarget } from './clean-real-day-provider-acquisition';
import { AcquisitionDatabaseFixture } from './clean-real-day-engagement.spec-support';
import type { GitHubTrendingDurableSnapshotReader } from './github-trending-durable-snapshot-reuse';
import { successfulProviderCollectionObservation, unavailableProviderCollectionObservation } from './provider-collection-observability';
import { evaluateProductionProviderCollectionState, providerMeetsProductionBlockingPolicy } from './production-collection-quality-policy';

const windowEnd = new Date('2026-07-24T00:00:00Z');
const target = (providerKey: CleanRealDaySourceBindingTarget['providerKey']): CleanRealDaySourceBindingTarget => ({
  tenantId: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222', interestId: 'interest', interestQuery: 'synthetic',
  sourceBindingId: `binding-${providerKey}`, scanPolicyId: `policy-${providerKey}`, providerKey,
  config: { maxItems: 10 }, sourceQuery: { mode: 'search', query: 'synthetic' },
});
const success = (source: CleanRealDaySourceBindingTarget, accepted = 1) => ({
  providerKey: source.providerKey, bindingFingerprint: 'binding', acquisitionMode: 'live_collection' as const,
  status: 'succeeded' as const, fetched: accepted, inserted: accepted, projected: accepted, skippedDuplicates: 0, warningCount: 0,
  observability: successfulProviderCollectionObservation({ telemetry: { targetItemCount: 10, collectedItemCount: accepted,
    acceptedItemCount: accepted, outsideWindowItemCount: 0, pageCount: 1, paginationDuplicateItemCount: 0,
    paginationStopReason: 'target_items', rateLimitEventCount: 0, newestAcceptedPublishedAt: new Date('2026-07-23T23:59:00Z') },
  fetched: accepted, inserted: accepted, storageDuplicates: 0, targetWindowEndedAt: windowEnd }),
});

it('records an unexpected rejection and continues without retrying the uncertain target', async () => {
  const broken = target('reddit'), healthy = target('hacker-news');
  const collect = jest.fn(async (source: CleanRealDaySourceBindingTarget) => {
    if (source === broken) throw new Error('synthetic private failure');
    return success(source, 10);
  });
  const scans = await runCleanRealDayProviderAcquisitionPlan({ targets: [broken, healthy], closedRequestedUtcDay: false,
    collectLive: collect, collectDurableSnapshot: collect, waitForXReadiness: true, failureReferenceAt: windowEnd });
  expect(collect.mock.calls.filter(([source]) => source === broken)).toHaveLength(1);
  expect(scans[0]).toMatchObject({ status: 'failed', executionState: 'unknown', attemptCount: 1 });
  expect(scans[1]).toMatchObject({ status: 'succeeded' });
  expect(JSON.stringify(scans)).not.toContain('synthetic private failure');
});

it('continues the real acquisition pipeline when one lease acquisition throws', async () => {
  const db = new AcquisitionDatabaseFixture();
  const lease = jest.spyOn(PrismaScanLeaseAdapter.prototype, 'acquire')
    .mockRejectedValueOnce(new Error('synthetic lease failure'));
  const fetch = jest.spyOn(CircuitBreakerSourceFetcherAdapter.prototype, 'fetch').mockResolvedValue({
    items: [{ externalId: 'hn:synthetic-lease', canonicalUrl: 'https://example.test/synthetic',
      title: 'Synthetic HN', body: 'Synthetic body', publishedAt: new Date('2026-07-23T23:59:00Z') }],
    nextCursor: 'synthetic-cursor', warnings: [],
  });
  const extractor = jest.spyOn(HttpReadabilityArticleContentExtractor.prototype, 'extract')
    .mockRejectedValue(new Error('No external HTTP'));
  try {
    const scans = await executeCleanRealDayProviderAcquisition({ targets: [target('reddit'), target('hacker-news')],
      connection: db.connection, durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader,
      requestedUtcDay: '2026-07-23', targetWindowEndedAt: windowEnd,
      runStartedAt: new Date('2026-07-23T12:00:00Z'), waitForXReadiness: false });
    expect(scans[0]).toMatchObject({ status: 'failed', executionState: 'unknown', attemptCount: 1 });
    expect(scans[1]).toMatchObject({ status: 'succeeded' });
    expect(lease).toHaveBeenCalled();
    expect(fetch.mock.calls.every(([scope]) => scope.sourceBindingId === 'binding-hacker-news')).toBe(true);
    expect(db.rows('sourceItem')).toHaveLength(1);
    expect(db.rows('feedItem')).toHaveLength(1);
    expect(db.rows('cursorCheckpoint')).toEqual([expect.objectContaining({ sourceBindingId: 'binding-hacker-news',
      cursorPayload: expect.objectContaining({ cursor: 'synthetic-cursor' }) })]);
  } finally { lease.mockRestore(); fetch.mockRestore(); extractor.mockRestore(); }
});

it.each(['scan_lease_release_failed', 'scan_outcome_reporting_failed'])('does not retry an ambiguous %s result', async (reason) => {
  const db = new AcquisitionDatabaseFixture();
  const execute = jest.spyOn(ExecuteScanUseCase.prototype, 'execute')
    .mockResolvedValueOnce(err(new DomainError('external.dependency_unavailable', 'synthetic', { reason })))
    .mockResolvedValue(ok({ scanJobId: 'synthetic', fetched: 10, inserted: 10, projected: 10, skippedDuplicates: 0, warnings: [],
      telemetry: { targetItemCount: 10, collectedItemCount: 10, acceptedItemCount: 10, outsideWindowItemCount: 0,
        pageCount: 1, paginationDuplicateItemCount: 0, paginationStopReason: 'target_items', rateLimitEventCount: 0,
        newestAcceptedPublishedAt: new Date('2026-07-23T23:59:00Z') } }));
  try {
    const scans = await executeCleanRealDayProviderAcquisition({ targets: [target('reddit'), target('hacker-news')],
      connection: db.connection, durableSnapshotReader: {} as GitHubTrendingDurableSnapshotReader,
      requestedUtcDay: '2026-07-23', targetWindowEndedAt: windowEnd,
      runStartedAt: new Date('2026-07-23T12:00:00Z'), waitForXReadiness: false });
    expect(scans[0]).toMatchObject({ status: 'failed', executionState: 'unknown', attemptCount: 1 });
    expect(scans[1]?.status).toBe('succeeded');
    expect(execute).toHaveBeenCalledTimes(2);
  } finally { execute.mockRestore(); }
});

it('does not select an earlier successful partial X result after a later unknown retry', async () => {
  jest.useFakeTimers();
  try {
  const x = target('x-twitter');
  const collect = jest.fn().mockResolvedValueOnce(success(x, 1)).mockRejectedValue(new Error('uncertain'));
  const pending = runCleanRealDayProviderAcquisitionPlan({ targets: [x], closedRequestedUtcDay: false,
    collectLive: collect, collectDurableSnapshot: collect, waitForXReadiness: true, failureReferenceAt: windowEnd });
  await jest.runAllTimersAsync();
  const scans = await pending;
  expect(collect).toHaveBeenCalledTimes(2);
  expect(scans[0]).toMatchObject({ status: 'failed', executionState: 'unknown', attemptCount: 2 });
  expect(providerMeetsProductionBlockingPolicy(scans[0]!)).toBe(false);
  } finally { jest.useRealTimers(); }
});

it.each([false, true])('unknown GitHub cannot pass blocking policy when closed=%s', async (closed) => {
  const github = target('github-trending-page');
  const collect = jest.fn().mockRejectedValue(new DomainError('external.dependency_unavailable', 'private'));
  const [scan] = await runCleanRealDayProviderAcquisitionPlan({ targets: [github], closedRequestedUtcDay: closed,
    collectLive: collect, collectDurableSnapshot: collect, waitForXReadiness: false, failureReferenceAt: windowEnd });
  expect(collect).toHaveBeenCalledTimes(1);
  expect(evaluateProductionProviderCollectionState({ collectionDate: '2026-07-23', closedRequestedUtcDay: closed,
    scan: scan!, targetWindowItemCount: 0 })).toMatchObject({ policy: 'blocking', retryDisposition: 'none',
      reasonCodes: expect.arrayContaining(['execution_outcome_unknown']) });
});

it('does not accept an unknown result even if it resembles an otherwise valid unavailable snapshot', () => {
  const observation = unavailableProviderCollectionObservation({ status: 'failed', acquisitionMode: 'durable_snapshot_reuse',
    targetItemCount: 10, targetWindowEndedAt: windowEnd });
  const scan = { providerKey: 'github-trending-page' as const, bindingFingerprint: 'binding', acquisitionMode: 'durable_snapshot_reuse' as const,
    status: 'failed' as const, executionState: 'unknown' as const, failureFingerprint: 'fingerprint', observability: observation };
  expect(evaluateProductionProviderCollectionState({ collectionDate: '2026-07-23', closedRequestedUtcDay: true,
    scan, targetWindowItemCount: 0 }).policy).toBe('blocking');
});
