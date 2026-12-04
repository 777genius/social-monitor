import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_summaries/src/domain/entities/preliminary_summary_content.dart';
import 'package:social_monitor_summaries/src/domain/entities/published_preliminary_summary.dart';
import 'package:social_monitor_summaries/src/presentation/components/published_preliminary_summary_section.dart';

void main() {
  testWidgets(
    'shows publication and coverage disclosures with source actions',
    (tester) async {
      tester.view.physicalSize = const Size(320, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final summary = PublishedPreliminarySummary(
        publicationId: 'synthetic-publication',
        digest: 'a' * 64,
        localDay: '2026-11-26',
        timezone: 'Europe/Kyiv',
        title: 'Synthetic review',
        coverageDisclosure: 'Synthetic incomplete coverage.',
        claims: [
          PreliminarySummaryClaim(
            text: '<script>Plain synthetic text</script>',
            links: [
              PreliminarySummaryLink(
                label: 'Source 1',
                uri: Uri.parse('https://example.test/source'),
              ),
            ],
          ),
        ],
      );
      Uri? opened;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: PublishedPreliminarySummarySection(
                summary: summary,
                onOpenSource: (uri) => opened = uri,
              ),
            ),
          ),
        ),
      );
      expect(find.text('Published preliminary summary'), findsOneWidget);
      expect(find.text('Preview — not published'), findsNothing);
      expect(find.text('Preliminary'), findsOneWidget);
      expect(find.text('Incomplete coverage'), findsOneWidget);
      expect(find.text('Not assessed by Jev'), findsOneWidget);
      expect(find.text('Synthetic incomplete coverage.'), findsOneWidget);
      expect(
        find.text('<script>Plain synthetic text</script>'),
        findsOneWidget,
      );
      await tester.tap(find.text('example.test · Source 1'));
      expect(opened.toString(), 'https://example.test/source');
      expect(tester.takeException(), isNull);
    },
  );
}
