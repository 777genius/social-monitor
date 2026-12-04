import 'package:flutter/material.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';

import '../../domain/entities/published_preliminary_summary.dart';
import 'preliminary_summary_content_section.dart';

/// Requires a published read model; previews remain explicitly unpublished.
final class PublishedPreliminarySummarySection extends StatelessWidget {
  const PublishedPreliminarySummarySection({
    super.key,
    required this.summary,
    required this.onOpenSource,
  });

  final PublishedPreliminarySummary summary;
  final ValueChanged<Uri> onOpenSource;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(
        'Published preliminary summary',
        style: Theme.of(context).textTheme.titleMedium,
      ),
      const SizedBox(height: AppSpacing.xs),
      PreliminarySummaryContentSection(
        title: summary.title,
        localDay: summary.localDay,
        timezone: summary.timezone,
        coverageDisclosure: summary.coverageDisclosure,
        claims: summary.claims,
        onOpenSource: onOpenSource,
      ),
    ],
  );
}
