import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/contracts/reader_source_launcher.dart';
import 'package:social_monitor_summaries/src/application/contracts/summary_review_catalog.dart';
import 'package:social_monitor_summaries/src/application/queries/load_workspace_summary_query.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_published_summary_use_case.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_workspace_summary_history_use_case.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_workspace_summary_use_case.dart';
import 'package:social_monitor_summaries/src/application/use_cases/open_reader_source_use_case.dart';
import 'package:social_monitor_summaries/src/domain/aggregates/reader_summary.dart';
import 'package:social_monitor_summaries/src/infrastructure/mappers/summary_mapper.dart';
import 'package:social_monitor_summaries/src/presentation/stores/published_summary_store.dart';

import '../../support/summaries_test_fixtures.dart';

void main() {
  test(
    'completed-day refresh remains available when today is selectable',
    () async {
      final catalog = _DailyCatalog();
      final store = _store(catalog);
      addTearDown(store.dispose);
      final yesterday = store.selectedPeriod;

      expect(store.canNavigateToNextPeriod, isTrue);
      expect(store.isViewingLatestDailySummary, isTrue);
      await store.refreshIfNewer();
      expect(catalog.queries.single.period, yesterday);
      expect(store.selectedPeriod, yesterday);

      await store.showPreviousPeriod();
      final count = catalog.queries.length;
      expect(store.isViewingLatestDailySummary, isFalse);
      await store.refreshIfNewer();
      expect(catalog.queries, hasLength(count));
    },
  );

  test(
    'public reader advances yesterday to today and blocks tomorrow',
    () async {
      final catalog = _DailyCatalog();
      final store = _store(catalog);
      addTearDown(store.dispose);
      final yesterday = store.selectedPeriod;

      expect(store.canNavigateToNextPeriod, isTrue);
      await store.showNextPeriod();

      final today = store.selectedPeriod;
      expect(today.startedAt, yesterday.endedAt);
      expect(today.endedAt, yesterday.endedAt.add(const Duration(days: 1)));
      expect(catalog.queries.single.period, today);
      expect(catalog.queries.single.allowLatestFallback, isFalse);
      expect(store.canNavigateToNextPeriod, isFalse);
      expect(store.isCurrentPeriod, isTrue);

      await store.showNextPeriod();
      expect(catalog.queries, hasLength(1));

      // A refresh of an unpublished current day must not return to yesterday.
      await store.refreshIfNewer();
      expect(catalog.queries.last.period, today);
      expect(store.selectedPeriod, today);
    },
  );

  test('calendar selects today exactly and clamps future dates', () async {
    final catalog = _DailyCatalog();
    final store = _store(catalog);
    addTearDown(store.dispose);
    final day = store.selectedPeriod.endedAt;

    await store.selectCalendarDate(day);
    expect(store.selectedPeriod.startedAt, day);
    expect(catalog.queries.single.period.startedAt, day);
    await store.selectCalendarDate(day.add(const Duration(days: 7)));
    expect(store.selectedPeriod.startedAt, day);
    expect(catalog.queries.last.period.startedAt, day);
  });

  test('default and explicit readers do not opt into unfinished days', () {
    final catalog = _DailyCatalog();
    final publishedOnly = _store(catalog, allowUnpublishedDays: false);
    final explicit = _store(catalog, summaryId: 'published-edition');
    addTearDown(publishedOnly.dispose);
    addTearDown(explicit.dispose);

    expect(publishedOnly.allowCurrentDay, isFalse);
    expect(explicit.allowCurrentDay, isFalse);
    expect(publishedOnly.canNavigateToNextPeriod, isFalse);
    expect(explicit.canNavigateToNextPeriod, isFalse);
  });

  test(
    'late current-day article cannot replace a newly selected day',
    () async {
      final pendingToday = Completer<Result<WorkspaceSummarySnapshot>>();
      final catalog = _DailyCatalog();
      final store = _store(catalog);
      addTearDown(store.dispose);
      final yesterday = store.selectedPeriod;
      final today = SummaryPeriod(
        cadence: SummaryPeriodCadence.daily,
        startedAt: yesterday.endedAt,
        endedAt: yesterday.endedAt.add(const Duration(days: 1)),
        timezone: 'UTC',
      );
      catalog.pending = pendingToday.future;
      final navigation = store.showNextPeriod();
      catalog.pending = null;
      await store.showPreviousPeriod();
      pendingToday.complete(
        Result.success(WorkspaceSummarySnapshot(current: _article(today))),
      );
      await navigation;

      expect(store.selectedPeriod, yesterday);
      expect(store.state, isA<EmptyViewState<ReaderSummary>>());
    },
  );
  test('late current-day history refresh cannot undo day navigation', () async {
    final history = Completer<Result<WorkspaceSummarySnapshot>>();
    final catalog = _DailyCatalog()..history = history.future;
    final store = _store(catalog);
    addTearDown(store.dispose);
    final yesterday = store.selectedPeriod;
    final today = SummaryPeriod(
      cadence: SummaryPeriodCadence.daily,
      startedAt: yesterday.endedAt,
      endedAt: yesterday.endedAt.add(const Duration(days: 1)),
      timezone: 'UTC',
    );
    catalog.result = Result.success(
      WorkspaceSummarySnapshot(current: _article(today)),
    );
    await store.showNextPeriod();
    final refresh = store.refreshIfNewer();
    expect(catalog.historyQueries.single.period, today);
    catalog.result = null;
    await store.showPreviousPeriod();
    history.complete(
      Result.success(
        WorkspaceSummarySnapshot(
          availableSummaryReferences: [
            PublishedSummaryReference(
              summaryId: 'updated-current-day-article',
              period: today,
            ),
          ],
        ),
      ),
    );
    await refresh;

    expect(store.selectedPeriod, yesterday);
    expect(store.state, isA<EmptyViewState<ReaderSummary>>());
  });
}

PublishedSummaryStore _store(
  _DailyCatalog catalog, {
  bool allowUnpublishedDays = true,
  String? summaryId,
}) => PublishedSummaryStore(
  scope: summaryWorkspaceScope,
  loadLatest: LoadWorkspaceSummaryUseCase(catalog),
  loadHistory: LoadWorkspaceSummaryHistoryUseCase(catalog),
  loadPublished: LoadPublishedSummaryUseCase(catalog),
  openReaderSource: const OpenReaderSourceUseCase(_SourceLauncher()),
  allowUnpublishedDays: allowUnpublishedDays,
  summaryId: summaryId,
);

ReaderSummary _article(SummaryPeriod period) =>
    const SummaryMapper().readerSummaryToDomain(
      readerSummaryApiDto(
        id: 'current-day-article',
        period: summaryPeriodApiDto(
          startedAt: period.startedAt,
          endedAt: period.endedAt,
          periodKey: null,
        ),
      ),
    );

final class _DailyCatalog extends Fake implements SummaryReviewCatalog {
  final List<LoadWorkspaceSummaryQuery> queries = [];
  Future<Result<WorkspaceSummarySnapshot>>? pending;
  Result<WorkspaceSummarySnapshot>? result;
  Future<Result<WorkspaceSummarySnapshot>>? history;
  final List<LoadWorkspaceSummaryQuery> historyQueries = [];

  @override
  Future<Result<WorkspaceSummarySnapshot>> loadWorkspaceSummaryHistory(
    LoadWorkspaceSummaryQuery query,
  ) {
    historyQueries.add(query);
    return history ??
        Future.value(const Result.success(WorkspaceSummarySnapshot()));
  }

  @override
  Future<Result<WorkspaceSummarySnapshot>> loadWorkspaceSummary(
    LoadWorkspaceSummaryQuery query,
  ) {
    queries.add(query);
    return pending ??
        Future.value(
          result ?? const Result.success(WorkspaceSummarySnapshot()),
        );
  }
}

final class _SourceLauncher implements ReaderSourceLauncher {
  const _SourceLauncher();

  @override
  Future<Result<Unit>> open(Uri uri) async => const Result.success(Unit.value);
}
