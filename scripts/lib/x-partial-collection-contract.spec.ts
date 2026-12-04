import { FixedClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { InMemorySourceProviderRegistry } from '@social-monitor/ingestion/adapters/source/in-memory-source-provider.registry';
import { RegistrySourceFetcherAdapter } from '@social-monitor/ingestion/adapters/source/registry-source-fetcher.adapter';
import { XTwitterSourceProvider } from '@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/x-twitter-experimental-daily-source.provider';
import type { XDailyCollectorClientPort } from '@social-monitor/ingestion/adapters/source/x-twitter-experimental-daily/x-daily-collector-client.port';
import { successfulScanCollectionExecutionMetadata } from '@social-monitor/ingestion/features/execute-scan/scan-collection-execution-metadata';
import type { ScanJobProps } from '@social-monitor/monitoring/domain/entities/scan-job';
import { effectiveProviderScanCadence } from '@social-monitor/monitoring/domain/policies/provider-scan-cadence';
import { evaluateManualScanAdmission, evaluateScheduledScanAdmission } from '@social-monitor/monitoring/domain/policies/scan-admission-policy';
import { successfulProviderCollectionObservation, withProviderCollectionWindowProof } from './provider-collection-observability';

const completedAt = new Date('2026-12-04T03:00:00Z');
const t = tenantId('TEST-tenant'), w = workspaceId('TEST-workspace');

it.each(['x_collector.partial_rate_limit', 'x_collector.partial_provider_failure',
  'x_collector.account_budget_limited', undefined])(
  'preserves partial through registry, metadata, admission and artifact (%s)', async code => {
    const collect: XDailyCollectorClientPort['collectDailySearch'] = jest.fn(async () => ({
      posts: [{ tweetId: '123', canonicalUrl: 'https://x.com/test/status/123',
        text: 'AI agents TEST', publishedAt: new Date('2026-12-04T02:59:00Z'),
        metrics: { likes: 100, retweets: 10, replies: 1 }, mediaUrls: [],
        sourceProduct: 'latest' as const, trendScore: 111 }],
      warnings: code === undefined ? [] : [{ code, message: 'TEST incomplete' }],
      run: { collectorEngine: 'TEST', collectorVersion: 'TEST',
        requestedLimit: 1, fetchedCount: 1, returnedCount: 1, partial: code === undefined },
    }));
    const provider = new XTwitterSourceProvider({ collectDailySearch: collect }, new FixedClock(completedAt));
    const fetcher = new RegistrySourceFetcherAdapter(new InMemorySourceProviderRegistry([provider], []));
    const sourceQuery = { mode: 'search' as const, query: 'ai agents', parameters: { maxItems: 1 } };
    const command = { tenantId: t, workspaceId: w, scanJobId: 'TEST-scan',
      sourceBindingId: 'TEST-binding', correlationId: 'TEST-correlation', providerKey: 'x-twitter', sourceQuery };
    const result = await fetcher.fetch(command);
    expect(result.items).toHaveLength(1);
    expect(result.telemetry).toMatchObject({ collectionComplete: false, backfillPending: false });
    const executionMetadata = successfulScanCollectionExecutionMetadata({ providerKey: 'x-twitter',
      sourceQuery, telemetry: result.telemetry, insertedItemCount: 1, storageDuplicateItemCount: 0 });
    const latest: ScanJobProps = { tenantId: t, workspaceId: w, id: 'TEST-scan',
      sourceBindingId: 'TEST-binding', scanPolicyId: 'TEST-policy', idempotencyKey: 'TEST-request',
      requestedAt: completedAt, completedAt, status: 'succeeded', executionMetadata };
    const facts = { activeScan: false, latestJob: latest, recentJobs: [latest],
      cadence: effectiveProviderScanCadence({ providerKey: 'x-twitter', intervalSeconds: 86400, freshnessSeconds: 86400 }) };
    for (const seconds of [0, 1, 60, 300, 899]) {
      const now = new Date(completedAt.getTime() + seconds * 1000);
      const admission = evaluateManualScanAdmission({ ...facts, now });
      expect(admission.freshSuccess).toBe(false);
      expect(admission.reason).toBe('provider_failure_backoff');
      expect(evaluateScheduledScanAdmission({ ...facts, now, duplicateWindow: false })).toEqual(admission);
    }
    expect(collect).toHaveBeenCalledTimes(1);
    const eligible = evaluateManualScanAdmission({ ...facts, now: new Date(completedAt.getTime() + 900_000) });
    expect(eligible.reason).toBeNull();
    await fetcher.fetch({ ...command, scanJobId: 'TEST-next-scan' });
    expect(collect).toHaveBeenCalledTimes(2);

    const observation = successfulProviderCollectionObservation({ telemetry: result.telemetry,
      fetched: 1, inserted: 1, storageDuplicates: 0, targetWindowEndedAt: completedAt });
    expect(observation.collectionComplete).toBe(false);
    const final = withProviderCollectionWindowProof({ observation,
      windowItemCount: 100, newestPublishedAt: new Date('2026-12-04T02:59:00Z'), targetWindowEndedAt: completedAt });
    if (code !== 'x_collector.partial_rate_limit') expect(final.slo.met).toBe(true);
    expect(final.coverageState).toBe(code === 'x_collector.partial_rate_limit' ? 'degraded' : 'complete');
    expect(final.collectionComplete).toBe(false);
  });
