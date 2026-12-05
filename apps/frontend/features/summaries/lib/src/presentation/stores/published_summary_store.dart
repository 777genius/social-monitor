import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../application/commands/open_reader_source_command.dart';
import '../../application/queries/load_published_summary_query.dart';
import '../../application/queries/load_workspace_summary_query.dart';
import '../../application/use_cases/load_published_summary_use_case.dart';
import '../../application/use_cases/load_workspace_summary_history_use_case.dart';
import '../../application/use_cases/load_workspace_summary_use_case.dart';
import '../../application/use_cases/open_reader_source_use_case.dart';
import '../../domain/aggregates/reader_summary.dart';
import '../workflows/summary_period_navigation.dart';

part '../workflows/published_summary_refresh_workflow.dart';
part '../workflows/published_summary_initial_load_workflow.dart';
part '../workflows/published_summary_navigation_workflow.dart';

final class PublishedSummaryStore extends ChangeNotifier {
  PublishedSummaryStore({
    required WorkspaceScope scope,
    required LoadWorkspaceSummaryUseCase loadLatest,
    required LoadWorkspaceSummaryHistoryUseCase loadHistory,
    required LoadPublishedSummaryUseCase loadPublished,
    required OpenReaderSourceUseCase openReaderSource,
    this.summaryId,
    this.allowUnpublishedDays = false,
    void Function(String summaryId)? onSummarySelected,
    OperationGenerationGuard? generationGuard,
    OperationGenerationGuard? historyGenerationGuard,
  }) : _scope = scope,
       _loadLatest = loadLatest,
       _loadHistory = loadHistory,
       _loadPublished = loadPublished,
       _openReaderSource = openReaderSource,
       _onSummarySelected = onSummarySelected,
       _generationGuard = generationGuard ?? OperationGenerationGuard(),
       _historyGenerationGuard =
           historyGenerationGuard ?? OperationGenerationGuard();

  final WorkspaceScope _scope;
  final LoadWorkspaceSummaryUseCase _loadLatest;
  final LoadWorkspaceSummaryHistoryUseCase _loadHistory;
  final LoadPublishedSummaryUseCase _loadPublished;
  final OpenReaderSourceUseCase _openReaderSource;
  final void Function(String summaryId)? _onSummarySelected;
  final OperationGenerationGuard _generationGuard;
  final OperationGenerationGuard _historyGenerationGuard;
  final OperationGenerationGuard _prefetchGenerationGuard =
      OperationGenerationGuard();
  final String? summaryId;
  final bool allowUnpublishedDays;

  bool get canBrowseUnpublishedDaily =>
      allowUnpublishedDays &&
      selectedPeriodPreset == SummaryPeriodPreset.daily &&
      (summaryId == null || summaryId!.trim().isEmpty);
  // Only the public daily reader can select an unfinished UTC day.
  bool get allowCurrentDay => canBrowseUnpublishedDaily;

  final Map<String, ReaderSummary> _summaryCache = {};
  final Map<String, Future<void>> _summaryPrefetches = {};

  AsyncViewState<ReaderSummary> state = const InitialViewState<ReaderSummary>();
  SummaryPeriodPreset selectedPeriodPreset = SummaryPeriodPreset.daily;
  List<SummaryPeriod> availablePeriods = const [];
  List<PublishedSummaryReference> availableSummaryReferences = const [];
  DateTime? _selectedPeriodEndedAt;

  SummaryPeriod get selectedPeriod =>
      selectedPeriodPreset.resolve(periodEndedAt: _selectedPeriodEndedAt);

  List<SummaryPeriod> get availablePeriodsForPreset =>
      availablePeriods
          .where(
            (period) =>
                summaryPeriodMatchesPreset(period, selectedPeriodPreset),
          )
          .toList(growable: false)
        ..sort((left, right) => left.endedAt.compareTo(right.endedAt));

  bool get canNavigateToPreviousPeriod => canBrowseUnpublishedDaily
      ? selectedPeriod.startedAt.isAfter(DateTime.utc(2020))
      : _adjacentAvailablePeriod(-1) != null;

  bool get canNavigateToNextPeriod => canBrowseUnpublishedDaily
      ? selectedPeriodPreset.canNavigateNext(
          selectedPeriod.endedAt,
          includeCurrentDay: allowCurrentDay,
        )
      : _adjacentAvailablePeriod(1) != null;

  bool get isCurrentPeriod {
    if (canBrowseUnpublishedDaily) {
      return selectedPeriod.endedAt ==
          SummaryPeriodPreset.daily.currentPeriodEndedAt(
            includeCurrentDay: allowCurrentDay,
          );
    }
    final periods = availablePeriodsForPreset;
    return periods.isEmpty ||
        sameSummaryPeriodWindow(selectedPeriod, periods.last);
  }

  bool get isViewingLatestDailySummary {
    final requestedId = summaryId?.trim();
    if ((requestedId != null && requestedId.isNotEmpty) ||
        selectedPeriodPreset != SummaryPeriodPreset.daily) {
      return false;
    }
    if (canBrowseUnpublishedDaily) {
      // Browsing today must preserve refresh for the latest completed day.
      final completedDayEnd = SummaryPeriodPreset.daily.currentPeriodEndedAt();
      return selectedPeriod.endedAt == completedDayEnd ||
          selectedPeriod.endedAt ==
              completedDayEnd.add(const Duration(days: 1));
    }
    return isCurrentPeriod;
  }

  Future<void> load() async {
    final generation = _generationGuard.markOperationStarted();
    final previous = switch (state) {
      ReadyViewState<ReaderSummary>(:final value) => value,
      LoadingViewState<ReaderSummary>(:final previousValue) => previousValue,
      _ => null,
    };
    state = LoadingViewState<ReaderSummary>(previousValue: previous);
    notifyListeners();

    final requestedId = summaryId?.trim();
    if (requestedId == null || requestedId.isEmpty) {
      await _loadInitialSummaryAndHistory(generation);
      return;
    }

    final result = await _loadPublished(
      LoadPublishedSummaryQuery(scope: _scope, summaryId: requestedId),
    );
    if (!_generationGuard.isCurrent(generation)) {
      return;
    }

    final current = _publishInitialResult(result);
    if (current != null) {
      await _refreshAvailablePeriods();
    }
    _prefetchAdjacentSummaries();
  }

  ReaderSummary? _publishInitialResult(
    Result<WorkspaceSummarySnapshot> result, {
    WorkspaceSummarySnapshot? history,
  }) {
    ReaderSummary? current;
    state = result.fold(
      onSuccess: (snapshot) {
        final summary = snapshot.current;
        if (summary != null) {
          current = summary;
          _rememberSummary(summary);
          _selectPeriod(summary.period);
          availablePeriods = mergeSummaryPeriods(
            [...availablePeriods, ...?history?.availablePeriods],
            [...snapshot.availablePeriods, summary.period],
          );
          availableSummaryReferences = mergePublishedSummaryReferences(
            [
              ...availableSummaryReferences,
              ...?history?.availableSummaryReferences,
            ],
            [
              ...snapshot.availableSummaryReferences,
              PublishedSummaryReference(
                summaryId: summary.id,
                period: summary.period,
              ),
            ],
          );
        }
        return summary == null
            ? const EmptyViewState<ReaderSummary>(
                reason: 'No published daily summary is available yet.',
              )
            : ReadyViewState<ReaderSummary>(
                summary,
                isDegraded: summary.isDegraded,
              );
      },
      onFailure: (failure) => FailureViewState<ReaderSummary>(failure: failure),
    );
    notifyListeners();
    return current;
  }

  SummaryPeriod? _adjacentAvailablePeriod(int offset) {
    final periods = availablePeriodsForPreset;
    final index = periods.indexWhere(
      (period) => sameSummaryPeriodWindow(period, selectedPeriod),
    );
    final nextIndex = index + offset;
    return index < 0 || nextIndex < 0 || nextIndex >= periods.length
        ? null
        : periods[nextIndex];
  }

  void _notifyChanged() => notifyListeners();

  void _selectPeriod(SummaryPeriod period) {
    selectedPeriodPreset = summaryPeriodPresetFor(period);
    _selectedPeriodEndedAt = period.endedAt;
  }

  PublishedSummaryReference? _referenceForPeriod(SummaryPeriod period) {
    for (final reference in availableSummaryReferences) {
      if (sameSummaryPeriodWindow(reference.period, period)) {
        return reference;
      }
    }
    return null;
  }

  PublishedSummaryReference? _latestReference(
    Iterable<PublishedSummaryReference> references,
    SummaryPeriodPreset preset,
  ) {
    final matches =
        references
            .where(
              (reference) =>
                  summaryPeriodMatchesPreset(reference.period, preset),
            )
            .toList(growable: false)
          ..sort(
            (left, right) =>
                left.period.endedAt.compareTo(right.period.endedAt),
          );
    return matches.isEmpty ? null : matches.last;
  }

  Future<void> openUrl(String canonicalUrl) async {
    final current = switch (state) {
      ReadyViewState<ReaderSummary>(:final value) => value,
      _ => null,
    };
    if (current == null && !canBrowseUnpublishedDaily) {
      return;
    }
    final sourceContextId = current?.id ?? _scope.workspaceId;
    await _openReaderSource(
      OpenReaderSourceCommand(
        summaryId: sourceContextId,
        kind: 'read_source',
        label: 'Open source',
        canonicalUrl: canonicalUrl,
        idempotencyKey:
            '$sourceContextId:public-source:${canonicalUrl.hashCode}',
      ),
    );
  }

  @override
  void dispose() {
    _generationGuard.invalidate();
    _historyGenerationGuard.invalidate();
    _prefetchGenerationGuard.invalidate();
    _summaryCache.clear();
    _summaryPrefetches.clear();
    super.dispose();
  }
}
