import 'dart:async';

import 'package:flutter/material.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../domain/entities/published_preliminary_summary.dart';
import '../components/published_preliminary_summary_section.dart';
import '../stores/published_preliminary_summary_store.dart';

final class PublishedPreliminarySummaryPage extends StatefulWidget {
  const PublishedPreliminarySummaryPage({
    super.key,
    required this.store,
    required this.query,
  });

  final PublishedPreliminarySummaryStore store;
  final LoadPublishedPreliminarySummaryQuery query;

  @override
  State<PublishedPreliminarySummaryPage> createState() =>
      _PublishedPreliminarySummaryPageState();
}

final class _PublishedPreliminarySummaryPageState
    extends State<PublishedPreliminarySummaryPage> {
  @override
  void initState() {
    super.initState();
    unawaited(widget.store.load(widget.query));
  }

  @override
  void didUpdateWidget(PublishedPreliminarySummaryPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.store != widget.store || oldWidget.query != widget.query) {
      unawaited(widget.store.load(widget.query));
    }
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: widget.store,
    builder: (context, _) => SingleChildScrollView(
      padding: appPageSurfaceInsets(context),
      child: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720),
          child: switch (widget.store.state) {
            ReadyViewState<PublishedPreliminarySummary>(:final value) => Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Align(
                  alignment: Alignment.centerRight,
                  child: TextButton.icon(
                    onPressed: () => unawaited(widget.store.refresh()),
                    icon: const Icon(Icons.refresh),
                    label: const Text('Refresh'),
                  ),
                ),
                PublishedPreliminarySummarySection(
                  summary: value,
                  onOpenSource: (uri) =>
                      unawaited(widget.store.openSource(uri)),
                ),
              ],
            ),
            EmptyViewState<PublishedPreliminarySummary>(:final reason) =>
              AppEmptyState(
                title: 'Preliminary summary unavailable',
                message: reason,
                icon: Icons.article_outlined,
                action: TextButton(
                  onPressed: () => unawaited(widget.store.refresh()),
                  child: const Text('Refresh'),
                ),
              ),
            PermissionRequiredViewState<PublishedPreliminarySummary>(
              :final message,
            ) =>
              AppInlineProblem(
                title: 'Access unavailable',
                message: message,
                actionLabel: 'Retry',
                onAction: () => unawaited(widget.store.refresh()),
              ),
            FailureViewState<PublishedPreliminarySummary>(:final failure) =>
              AppInlineProblem(
                title: 'Preliminary summary unavailable',
                message: failure.message,
                actionLabel: 'Retry',
                onAction: () => unawaited(widget.store.refresh()),
              ),
            _ => const Center(child: CircularProgressIndicator()),
          },
        ),
      ),
    ),
  );
}
