import 'package:flutter/material.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';

import '../../domain/entities/preliminary_summary_preview.dart';
import 'preliminary_summary_content_section.dart';

/// Displays a review-only value. The caller owns the guarded source-opening action.
final class PreliminarySummaryPreviewSection extends StatelessWidget {
  const PreliminarySummaryPreviewSection({
    super.key,
    required this.preview,
    required this.onOpenSource,
  });

  final PreliminarySummaryPreview preview;
  final ValueChanged<Uri> onOpenSource;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'Preview — not published',
          style: Theme.of(context).textTheme.titleMedium,
        ),
        const SizedBox(height: AppSpacing.xs),
        PreliminarySummaryContentSection(
          title: preview.title,
          localDay: preview.localDay,
          timezone: preview.timezone,
          coverageDisclosure: preview.coverageDisclosure,
          claims: preview.claims,
          onOpenSource: onOpenSource,
        ),
      ],
    );
  }
}
