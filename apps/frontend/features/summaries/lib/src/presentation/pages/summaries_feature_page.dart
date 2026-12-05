import 'dart:async';

import 'package:flutter/material.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../application/commands/decide_topic_recommendation_command.dart';
import '../../domain/aggregates/reader_summary.dart';
import '../../domain/entities/generated_summary.dart';
import '../../domain/entities/reader_summary_topic_recommendation.dart';
import '../components/preliminary_summary_day_section.dart';
import '../components/reader_summary_top_posts_section_sliver.dart';
import '../components/reader_summary_unpublished_posts_sliver.dart';
import '../components/summary_detail_panel.dart';
import '../components/summary_generation_status_presenter.dart';
import '../components/workspace_summary_panel.dart';
import '../stores/preliminary_summary_day_store.dart';
import '../stores/reader_posts_browse_store.dart';
import '../stores/summaries_review_store.dart';
import '../stores/top_posts_sort_store.dart';

class SummariesFeaturePage extends StatefulWidget {
  const SummariesFeaturePage({
    super.key,
    required this.store,
    this.autoload = true,
    this.topPostsSortStore,
    this.readerPostsBrowseStore,
    this.preliminarySummaryDayStore,
  });

  final SummariesReviewStore store;
  final bool autoload;
  final TopPostsSortStore? topPostsSortStore;
  final ReaderPostsBrowseStore? readerPostsBrowseStore;
  final PreliminarySummaryDayStore? preliminarySummaryDayStore;

  @override
  State<SummariesFeaturePage> createState() => _SummariesFeaturePageState();
}

class _SummariesFeaturePageState extends State<SummariesFeaturePage> {
  @override
  void initState() {
    super.initState();
    if (widget.autoload) {
      unawaited(widget.store.load());
    }
  }

  @override
  Widget build(BuildContext context) {
    final page = AnimatedBuilder(
      animation: widget.store,
      builder: (context, child) {
        return MediaQuery.removePadding(
          context: context,
          removeTop: true,
          child: CustomScrollView(
            key: const PageStorageKey<String>('summaries-feature-scroll-view'),
            slivers: [
              _SummariesBody(
                store: widget.store,
                topPostsSortStore: widget.topPostsSortStore,
                readerPostsBrowseStore: widget.readerPostsBrowseStore,
                preliminarySummaryDayStore: widget.preliminarySummaryDayStore,
              ),
            ],
          ),
        );
      },
    );
    return AppWebFindInPage(child: page);
  }
}

class _SummariesBody extends StatelessWidget {
  const _SummariesBody({
    required this.store,
    required this.topPostsSortStore,
    required this.readerPostsBrowseStore,
    required this.preliminarySummaryDayStore,
  });

  final SummariesReviewStore store;
  final TopPostsSortStore? topPostsSortStore;
  final ReaderPostsBrowseStore? readerPostsBrowseStore;
  final PreliminarySummaryDayStore? preliminarySummaryDayStore;

  @override
  Widget build(BuildContext context) {
    final pageInsets = appPageSurfaceInsets(context);
    final contentPadding = EdgeInsets.fromLTRB(
      pageInsets.left,
      AppSpacing.md,
      pageInsets.right,
      pageInsets.bottom,
    );
    final horizontalPadding = EdgeInsets.fromLTRB(
      pageInsets.left,
      0,
      pageInsets.right,
      0,
    );
    final state = store.listState;
    final items = switch (state) {
      ReadyViewState<PageResult<GeneratedSummary>>(:final value) => value.items,
      LoadingViewState<PageResult<GeneratedSummary>>(:final previousValue) =>
        previousValue?.items ?? const <GeneratedSummary>[],
      _ => const <GeneratedSummary>[],
    };
    final isCompact = AppScreenClass.of(context).isCompact;
    final selected = store.selectedSummary ?? items.firstOrNull;
    final workspaceSummaryState = store.workspaceSummaryState;
    final detailSummary = isCompact && !store.hasExplicitSelection
        ? null
        : selected;
    final showSummaryHistory =
        !_hasWorkspaceSummary(workspaceSummaryState) &&
        !_isWorkspaceSummaryLoadingWithoutPrevious(workspaceSummaryState) &&
        (items.isNotEmpty ||
            state is LoadingViewState<PageResult<GeneratedSummary>> ||
            state is FailureViewState<PageResult<GeneratedSummary>>);

    final content = switch (state) {
      FailureViewState<PageResult<GeneratedSummary>>(:final failure) =>
        AppInlineProblem(
          title: 'Summaries unavailable',
          message: failure.message,
          tone: AppProblemTone.warning,
          actionLabel: 'Retry',
          onAction: () => unawaited(store.load()),
        ),
      EmptyViewState<PageResult<GeneratedSummary>>() => const AppInlineProblem(
        title: 'No summaries',
        message: 'Generate a workspace summary after posts are collected.',
        tone: AppProblemTone.neutral,
      ),
      _ => AppResponsiveSplitView(
        list: AppDataList<GeneratedSummary>(
          items: items,
          stableId: (summary) => summary.id.value,
          isLoading: state is LoadingViewState<PageResult<GeneratedSummary>>,
          emptyTitle: 'No summaries',
          emptyMessage:
              'Generate a workspace summary after posts are collected.',
          itemBuilder: (context, summary, index) {
            return ListTile(
              selected: detailSummary?.id == summary.id,
              leading: const Icon(Icons.summarize_outlined),
              title: Text(summary.title),
              subtitle: Text('${summary.citations.length} citations'),
              trailing: AppStatusBadge(
                label: summaryGenerationStatusLabel(summary.status),
                tone: summaryGenerationStatusTone(summary.status),
              ),
              onTap: () => unawaited(store.selectSummary(summary.id)),
            );
          },
        ),
        detailTitle: detailSummary?.title ?? 'Summary detail',
        onCloseDetail: isCompact ? store.clearSelection : null,
        detail: detailSummary == null
            ? isCompact
                  ? null
                  : const AppInlineProblem(
                      title: 'Select a summary',
                      message: 'Choose a summary to review citations.',
                      tone: AppProblemTone.neutral,
                    )
            : SummaryDetailPanel(store: store, summary: detailSummary),
      ),
    };

    final reviewStore = store;
    final selectedPeriod = store.selectedSummaryPeriod;
    final selectedPreset = store.selectedSummaryPeriodPreset;
    final allowUnpublishedDays = store.allowUnpublishedDays;
    void refresh() => unawaited(store.loadWorkspaceSummary());
    void openSource(String summaryId, String url) => unawaited(
      store.openReaderSourceUrl(summaryId: summaryId, canonicalUrl: url),
    );

    final topPostsSummary = _summaryForTopPosts(workspaceSummaryState);
    final showPostFallback =
        allowUnpublishedDays &&
        readerPostsBrowseStore != null &&
        selectedPreset == SummaryPeriodPreset.daily &&
        _isMissingWorkspaceSummary(workspaceSummaryState);
    return SliverMainAxisGroup(
      slivers: [
        SliverToBoxAdapter(
          child: WorkspaceSummaryPanel(
            state: workspaceSummaryState,
            jobState: store.summaryJobState,
            readerActionState: store.readerActionState,
            topicRecommendationState: reviewStore.topicRecommendationState,
            activeReaderActionIdempotencyKey:
                store.activeReaderActionIdempotencyKey,
            lastReaderActionIdempotencyKey:
                store.lastReaderActionIdempotencyKey,
            selectedPeriod: selectedPeriod,
            selectedPeriodPreset: selectedPreset,
            availableSummaryPeriods: store.availableWorkspaceSummaryPeriods,
            canNavigateToPreviousPeriod: store.canShowPreviousSummaryPeriod,
            canNavigateToNextPeriod: store.canShowNextSummaryPeriod,
            onPeriodChanged: (preset) =>
                unawaited(store.selectWorkspaceSummaryPeriod(preset)),
            onPreviousPeriod: () =>
                unawaited(store.showPreviousWorkspaceSummaryPeriod()),
            onNextPeriod: () =>
                unawaited(store.showNextWorkspaceSummaryPeriod()),
            onCalendarDateSelected: (date) =>
                unawaited(store.selectWorkspaceSummaryCalendarDate(date)),
            onRetry: refresh,
            onGenerate: () => unawaited(store.requestWorkspaceSummary()),
            intentForAction: store.readerActionIntentFor,
            onAction: (summary, action, [feedbackReason]) => unawaited(
              store.submitReaderAction(summary, action, feedbackReason),
            ),
            topPostRatingFor: reviewStore.topPostRatingFor,
            onTopPostRating: reviewStore.submitTopPostRating,
            onTopicRecommendationDecision: (recommendation, status) async {
              await store.decideTopicRecommendation(
                recommendation: recommendation,
                action: _topicRecommendationDecisionAction(status),
              );
            },
            onOpenUrl: (summary, url) => openSource(summary.id, url),
            includeTopPosts: false,
            showPostFallback: showPostFallback,
            allowUnpublishedDates:
                allowUnpublishedDays && readerPostsBrowseStore != null,
            showRefreshSchedule: store.isViewingLatestWorkspaceSummary,
            onRefreshDue: refresh,
            contentPadding: contentPadding,
          ),
        ),
        if (preliminarySummaryDayStore case final preliminaryStore?)
          SliverToBoxAdapter(
            child: PreliminarySummaryDaySection(
              store: preliminaryStore,
              period: selectedPeriod,
            ),
          ),
        if (showPostFallback)
          ReaderSummaryUnpublishedPostsSliver(
            store: readerPostsBrowseStore!,
            period: selectedPeriod,
            contentPadding: horizontalPadding,
            onOpenUrl: (url) => openSource(store.scope.workspaceId, url),
          ),
        if (topPostsSummary != null)
          ReaderSummaryTopPostsSectionSliver(
            summary: topPostsSummary,
            contentPadding: horizontalPadding,
            sortStore: topPostsSortStore,
            browseStore: readerPostsBrowseStore,
            ratingFor: (item) =>
                reviewStore.topPostRatingFor(topPostsSummary, item),
            onRated: (item, rating, reason) => reviewStore.submitTopPostRating(
              topPostsSummary,
              item,
              rating,
              reason,
            ),
            onOpenUrl: (url) => openSource(topPostsSummary.id, url),
          ),
        if (showSummaryHistory && !showPostFallback)
          SliverPadding(
            padding: EdgeInsets.fromLTRB(
              pageInsets.left,
              AppSpacing.md,
              pageInsets.right,
              pageInsets.bottom,
            ),
            sliver: SliverToBoxAdapter(child: content),
          ),
      ],
    );
  }
}

bool _isMissingWorkspaceSummary(
  AsyncViewState<WorkspaceSummarySnapshot> state,
) => switch (state) {
  ReadyViewState<WorkspaceSummarySnapshot>(:final value) =>
    value.current == null,
  EmptyViewState<WorkspaceSummarySnapshot>() => true,
  _ => false,
};

ReaderSummary? _summaryForTopPosts(
  AsyncViewState<WorkspaceSummarySnapshot> state,
) {
  return switch (state) {
    ReadyViewState<WorkspaceSummarySnapshot>(:final value) => value.current,
    LoadingViewState<WorkspaceSummarySnapshot>(:final previousValue) =>
      previousValue?.current,
    _ => null,
  };
}

TopicRecommendationDecisionAction _topicRecommendationDecisionAction(
  ReaderSummaryTopicRecommendationDecisionStatus status,
) {
  return status == ReaderSummaryTopicRecommendationDecisionStatus.accepted
      ? TopicRecommendationDecisionAction.accept
      : status == ReaderSummaryTopicRecommendationDecisionStatus.pending
      ? TopicRecommendationDecisionAction.undo
      : TopicRecommendationDecisionAction.reject;
}

bool _hasWorkspaceSummary(AsyncViewState<WorkspaceSummarySnapshot> state) {
  return switch (state) {
    ReadyViewState<WorkspaceSummarySnapshot>(:final value) =>
      value.current != null,
    LoadingViewState<WorkspaceSummarySnapshot>(:final previousValue) =>
      previousValue?.current != null,
    _ => false,
  };
}

bool _isWorkspaceSummaryLoadingWithoutPrevious(
  AsyncViewState<WorkspaceSummarySnapshot> state,
) {
  return switch (state) {
    LoadingViewState<WorkspaceSummarySnapshot>(:final previousValue) =>
      previousValue?.current == null,
    _ => false,
  };
}
