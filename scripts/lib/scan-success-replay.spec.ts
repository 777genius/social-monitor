import { FixedClock } from '@social-monitor/shared-kernel';
import { ExecuteScanUseCase } from '@social-monitor/ingestion/features/execute-scan/execute-scan.use-case';
import {
  FakeFeedProjection, FakeScanAttemptRepository, FakeScanCursorRepository,
  FakeScanFailureQueue, FakeScanLease, FakeSourceItemRepository,
  FixedSourceFetcher, SequenceIdGenerator, makeExecuteScanCommand,
} from '@social-monitor/ingestion/features/execute-scan/execute-scan.use-case.spec-support';
import type { ScanExecutionReporterPort, SourceFetcherPort } from '@social-monitor/ingestion/ports';
import { MonitoringScanExecutionReporterAdapter } from '@social-monitor/monitoring/adapters/reporting/monitoring-scan-execution-reporter.adapter';
import { RecordScanExecutionUseCase } from '@social-monitor/monitoring/features/record-scan-execution/record-scan-execution.use-case';
import { ScanJob } from '@social-monitor/monitoring/domain/entities/scan-job';
import { isFreshSuccessfulScan, providerFailureBackoffUntil } from '@social-monitor/monitoring/domain/policies/scan-freshness-policy';
import { successfulProviderCollectionObservation, withProviderCollectionWindowProof } from './provider-collection-observability';
import { evaluateProductionProviderCollectionState } from './production-collection-quality-policy';

it.each((['x-twitter', 'rss'] as const).flatMap(providerKey =>
  ([false, true] as const).map(committed => ({ providerKey, committed }))))(
  'preserves partial $providerKey recovery when terminal report committed=$committed', async ({ providerKey, committed }) => {
  const completedAt = new Date('2026-06-05T12:00:00.000Z');
  const clock = new FixedClock(completedAt);
  const command = makeExecuteScanCommand({ providerKey });
  const baseFetcher = new FixedSourceFetcher();
  const fetcher: SourceFetcherPort = { fetch: async value => ({
    ...await baseFetcher.fetch(value),
    telemetry: { collectionComplete: false, backfillPending: providerKey === 'rss',
      targetItemCount: 10, collectedItemCount: 2, acceptedItemCount: 2,
      outsideWindowItemCount: 0, pageCount: 1, paginationDuplicateItemCount: 0,
      paginationStopReason: 'partial_retryable_failure', rateLimitEventCount: 1 },
  }) };
  const attempts = new FakeScanAttemptRepository();
  const cursors = new FakeScanCursorRepository();
  const failures = new FakeScanFailureQueue();
  let job = ScanJob.request({ ...command, id: command.scanJobId,
    idempotencyKey: 'TEST-recovered-partial', requestedAt: completedAt,
  }).markEnqueued({ enqueuedAt: completedAt });
  const reporter = new MonitoringScanExecutionReporterAdapter(new RecordScanExecutionUseCase({
    findById: async () => job,
    saveTerminalOutcome: async updated => { job = updated; return true; },
  }));
  const interruptedReporter: ScanExecutionReporterPort = {
    reportSucceeded: async value => {
      if (committed) await reporter.reportSucceeded(value);
      throw new Error('TEST interrupted terminal scan report');
    },
    reportFailed: value => reporter.reportFailed(value),
  };
  const useCase = (report: ScanExecutionReporterPort) => new ExecuteScanUseCase(
    fetcher, new FakeSourceItemRepository(), new FakeFeedProjection(), attempts,
    cursors, report, failures, new FakeScanLease(), new SequenceIdGenerator(), clock,
  );
  expect(await useCase(interruptedReporter).execute(command)).toMatchObject({
    ok: false, error: { details: { reason: 'scan_outcome_reporting_failed' } },
  });
  expect((await attempts.findByScanJob(command))?.toSnapshot().status).toBe('succeeded');
  expect(job.toSnapshot().status).toBe(committed ? 'succeeded' : 'enqueued');
  const committedMetadata = job.toSnapshot().executionMetadata;

  const replay = await useCase(reporter).execute(command);
  if (!replay.ok) throw replay.error;
  expect(replay.value.replayedWithoutTelemetry).toBe(true);
  expect(replay.value.telemetry).toBeUndefined();
  expect(replay.value.warnings).toEqual([
    'Scan result was replayed without collection telemetry; coverage is unknown.',
  ]);
  expect(baseFetcher.calls).toHaveLength(1);
  expect(cursors.saved).toHaveLength(1);
  expect(failures.retries).toHaveLength(0);
  expect(isFreshSuccessfulScan({ latestJob: job.toSnapshot(), freshnessSeconds: 86_400,
    now: new Date(completedAt.getTime() + 1_000) })).toBe(false);
  if (committed) {
    expect(job.toSnapshot().executionMetadata).toEqual(committedMetadata);
  } else {
    expect(job.toSnapshot().executionMetadata).toEqual({ schemaVersion: 1,
      status: 'succeeded', providerKey, collectionComplete: false,
      backfillPending: false, replayedWithoutTelemetry: true });
    const recentJobs = [job.toSnapshot()];
    expect(providerFailureBackoffUntil({ recentJobs, backoffSeconds: 300,
      now: new Date(completedAt.getTime() + 1_000) })).toEqual(new Date(completedAt.getTime() + 300_000));
    expect(providerFailureBackoffUntil({ recentJobs, backoffSeconds: 300,
      now: new Date(completedAt.getTime() + 300_000) })).toBeNull();
  }
  const observation = successfulProviderCollectionObservation({
    telemetry: replay.value.telemetry, replayedWithoutTelemetry: replay.value.replayedWithoutTelemetry,
    fetched: replay.value.fetched, inserted: replay.value.inserted,
    storageDuplicates: replay.value.skippedDuplicates, targetWindowEndedAt: completedAt,
  });
  const window = withProviderCollectionWindowProof({ observation, windowItemCount: 100,
    newestPublishedAt: completedAt, targetWindowEndedAt: completedAt });
  expect(window.coverageState).toBe('complete');
  expect(window.collectionComplete).toBe(false);
  expect(evaluateProductionProviderCollectionState({ collectionDate: '2026-06-05',
    closedRequestedUtcDay: false, targetWindowItemCount: 100,
    scan: { providerKey, status: 'succeeded', acquisitionMode: 'live_collection', observability: window },
  }).state).toBe('partial');
});
