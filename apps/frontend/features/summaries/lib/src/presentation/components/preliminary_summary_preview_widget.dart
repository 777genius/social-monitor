import 'package:flutter/material.dart';
import 'package:flutter/widget_previews.dart';

import '../../domain/entities/preliminary_summary_content.dart';
import '../../domain/entities/preliminary_summary_preview.dart';
import 'preliminary_summary_preview_section.dart';

@Preview(name: 'Preliminary summary', group: 'Summaries', size: Size(320, 640))
Widget preliminarySummaryReviewPreview() {
  final preview = PreliminarySummaryPreview(
    digest: 'a' * 64,
    localDay: '2026-11-26',
    timezone: 'Europe/Kyiv',
    title: 'Synthetic daily review',
    coverageDisclosure: 'Synthetic example with incomplete coverage.',
    claims: [
      PreliminarySummaryClaim(
        text: 'A synthetic source reports an illustrative update.',
        links: [
          PreliminarySummaryLink(
            label: 'Source 1',
            uri: Uri.parse('https://example.test/source'),
          ),
        ],
      ),
    ],
  );
  return MaterialApp(
    home: Scaffold(
      body: SingleChildScrollView(
        child: PreliminarySummaryPreviewSection(
          preview: preview,
          onOpenSource: (_) {},
        ),
      ),
    ),
  );
}
