import 'package:flutter/material.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';

import '../../domain/entities/preliminary_summary_content.dart';

/// Shared content only; the parent owns the publication-state label.
final class PreliminarySummaryContentSection extends StatelessWidget {
  const PreliminarySummaryContentSection({
    super.key,
    required this.title,
    required this.localDay,
    required this.timezone,
    required this.coverageDisclosure,
    required this.claims,
    required this.onOpenSource,
  });

  final String title;
  final String localDay;
  final String timezone;
  final String coverageDisclosure;
  final List<PreliminarySummaryClaim> claims;
  final ValueChanged<Uri> onOpenSource;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      const Wrap(
        spacing: AppSpacing.xs,
        runSpacing: AppSpacing.xs,
        children: [
          AppStatusBadge(label: 'Preliminary', tone: AppStatusTone.warning),
          AppStatusBadge(
            label: 'Incomplete coverage',
            tone: AppStatusTone.warning,
          ),
          AppStatusBadge(
            label: 'Not assessed by Jev',
            tone: AppStatusTone.neutral,
          ),
        ],
      ),
      const SizedBox(height: AppSpacing.sm),
      Text(title, style: Theme.of(context).textTheme.titleLarge),
      Text('$localDay · $timezone'),
      const SizedBox(height: AppSpacing.xs),
      Text(coverageDisclosure),
      for (final claim in claims) ...[
        const SizedBox(height: AppSpacing.md),
        Text(claim.text),
        Wrap(
          spacing: AppSpacing.xs,
          runSpacing: AppSpacing.xs,
          children: [
            for (final link in claim.links)
              Tooltip(
                message: '${link.uri.host} · ${link.label}',
                child: TextButton(
                  onPressed: () => onOpenSource(link.uri),
                  child: Text(
                    '${link.uri.host} · ${link.label}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ),
          ],
        ),
      ],
    ],
  );
}
