import 'dart:async';

import 'package:flutter/material.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';

import '../stores/preliminary_summary_day_store.dart';
import '../stores/published_summary_store.dart';
import '../stores/reader_posts_browse_store.dart';
import 'preliminary_summary_day_section.dart';
import 'reader_summary_unpublished_posts_sliver.dart';
import 'workspace_summary_period_shell.dart';

/// Public reader view when the selected day has posts but no published summary.
class PublishedUnpublishedDayView extends StatelessWidget {
  const PublishedUnpublishedDayView({
    super.key,
    required this.store,
    required this.browseStore,
    required this.preliminarySummaryDayStore,
    required this.summaryLoadError,
    required this.onOpenUrl,
  });

  final PublishedSummaryStore store;
  final ReaderPostsBrowseStore browseStore;
  final PreliminarySummaryDayStore? preliminarySummaryDayStore;
  final String? summaryLoadError;
  final ValueChanged<String> onOpenUrl;

  @override
  Widget build(BuildContext context) {
    final pageInsets = appPageSurfaceInsets(context);
    return CustomScrollView(
      key: const PageStorageKey<String>('published-summary-scroll-view'),
      slivers: [
        SliverToBoxAdapter(
          child: WorkspaceSummaryPeriodShell(
            selectedPeriod: store.selectedPeriod,
            selectedPreset: store.selectedPeriodPreset,
            availableSummaryPeriods: store.availablePeriods,
            canNavigateToPreviousPeriod: store.canNavigateToPreviousPeriod,
            canNavigateToNextPeriod: store.canNavigateToNextPeriod,
            onPeriodChanged: (preset) =>
                unawaited(store.selectPeriodPreset(preset)),
            onPreviousPeriod: () => unawaited(store.showPreviousPeriod()),
            onNextPeriod: () => unawaited(store.showNextPeriod()),
            onCalendarDateSelected: (date) =>
                unawaited(store.selectCalendarDate(date)),
            allowUnpublishedDates: true,
            allowCurrentDay: store.allowCurrentDay,
            isGenerating: false,
            exportSummary: null,
            contentPadding: EdgeInsets.fromLTRB(
              pageInsets.left,
              AppSpacing.md,
              pageInsets.right,
              0,
            ),
            child: summaryLoadError == null
                ? const AppInlineProblem(
                    title: 'No AI summary for this day',
                    message:
                        'Showing collected original posts below, ordered by '
                        'likes or source score. No AI-generated headlines or descriptions.',
                    tone: AppProblemTone.neutral,
                  )
                : AppInlineProblem(
                    title: 'Summary unavailable',
                    message:
                        '$summaryLoadError Original posts are still '
                        'available below.',
                    tone: AppProblemTone.warning,
                    actionLabel: 'Retry',
                    onAction: () => unawaited(store.load()),
                  ),
          ),
        ),
        if (preliminarySummaryDayStore case final preliminaryStore?)
          SliverToBoxAdapter(
            child: PreliminarySummaryDaySection(
              store: preliminaryStore,
              period: store.selectedPeriod,
            ),
          ),
        ReaderSummaryUnpublishedPostsSliver(
          store: browseStore,
          period: store.selectedPeriod,
          contentPadding: EdgeInsets.fromLTRB(
            pageInsets.left,
            AppSpacing.md,
            pageInsets.right,
            pageInsets.bottom,
          ),
          onOpenUrl: onOpenUrl,
        ),
      ],
    );
  }
}
