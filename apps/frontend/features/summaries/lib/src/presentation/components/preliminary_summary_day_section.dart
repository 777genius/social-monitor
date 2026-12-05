import 'dart:async';
import 'package:flutter/material.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import '../../domain/entities/preliminary_summary_day_edition.dart';
import '../../domain/value_objects/summary_period.dart';
import '../stores/preliminary_summary_day_store.dart';
import 'published_preliminary_summary_section.dart';

/// Separate editorial surface; never masquerades as an AI or Jev summary.
final class PreliminarySummaryDaySection extends StatefulWidget {
  const PreliminarySummaryDaySection({
    super.key,
    required this.store,
    required this.period,
  });
  final PreliminarySummaryDayStore store;
  final SummaryPeriod period;
  @override
  State<PreliminarySummaryDaySection> createState() =>
      _PreliminarySummaryDaySectionState();
}

final class _PreliminarySummaryDaySectionState
    extends State<PreliminarySummaryDaySection> {
  String get _day => widget.period.startedAt.toIso8601String().substring(0, 10);
  void _load() {
    if (widget.period.cadence == SummaryPeriodCadence.daily) {
      unawaited(widget.store.load(_day));
    } else {
      widget.store.clear();
    }
  }

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(PreliminarySummaryDaySection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.store != widget.store || oldWidget.period != widget.period) {
      _load();
    }
  }

  @override
  Widget build(BuildContext context) =>
      widget.period.cadence != SummaryPeriodCadence.daily
      ? const SizedBox.shrink()
      : AnimatedBuilder(
          animation: widget.store,
          builder: (context, _) {
            final state = widget.store.state;
            return Padding(
              padding: appPageSurfaceInsets(context),
              child: switch (state) {
                EmptyViewState<List<PreliminarySummaryDayEdition>>() => Row(
                  children: [
                    const Expanded(
                      child: Text('No preliminary editions for this day.'),
                    ),
                    IconButton(
                      onPressed: () => unawaited(widget.store.refresh()),
                      tooltip: 'Refresh preliminary editions',
                      icon: const Icon(Icons.refresh),
                    ),
                  ],
                ),
                ReadyViewState<List<PreliminarySummaryDayEdition>>(
                  :final value,
                ) =>
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              'Preliminary editorial editions · $_day',
                              style: Theme.of(context).textTheme.titleLarge,
                            ),
                          ),
                          IconButton(
                            onPressed: () => unawaited(widget.store.refresh()),
                            tooltip: 'Refresh preliminary editions',
                            icon: const Icon(Icons.refresh),
                          ),
                        ],
                      ),
                      Text(
                        'Publication timezones: ${widget.store.timezones.join(', ')}. Separate from the AI summary and its UTC post window.',
                      ),
                      for (final edition in value) ...[
                        const SizedBox(height: AppSpacing.md),
                        PublishedPreliminarySummarySection(
                          key: ValueKey((
                            edition.interestId,
                            edition.summary.publicationId,
                          )),
                          summary: edition.summary,
                          onOpenSource: (uri) => unawaited(
                            widget.store.openSource(
                              edition.summary.publicationId,
                              uri,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                PermissionRequiredViewState<List<PreliminarySummaryDayEdition>>(
                  :final message,
                ) =>
                  AppInlineProblem(
                    title: 'Preliminary editions access unavailable',
                    message: message,
                    actionLabel: 'Retry',
                    onAction: () => unawaited(widget.store.refresh()),
                  ),
                FailureViewState<List<PreliminarySummaryDayEdition>>(
                  :final failure,
                ) =>
                  AppInlineProblem(
                    title: 'Preliminary editions unavailable',
                    message: failure.message,
                    actionLabel: 'Retry',
                    onAction: () => unawaited(widget.store.refresh()),
                  ),
                _ => const LinearProgressIndicator(),
              },
            );
          },
        );
}
