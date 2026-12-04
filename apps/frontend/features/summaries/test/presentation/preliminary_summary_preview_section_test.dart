import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_summaries/src/domain/entities/preliminary_summary_content.dart';
import 'package:social_monitor_summaries/src/domain/entities/preliminary_summary_preview.dart';
import 'package:social_monitor_summaries/src/presentation/components/preliminary_summary_preview_section.dart';

PreliminarySummaryPreview syntheticPreview({
  String label = 'Supporting source',
}) => PreliminarySummaryPreview(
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
        PreliminarySummaryLink(
          label: label,
          uri: Uri.parse('https://example.test/link'),
        ),
      ],
    ),
  ],
);

void main() {
  testWidgets(
    'shows a review-only disclosure and routes source taps to its caller',
    (tester) async {
      tester.view.physicalSize = const Size(320, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final preview = syntheticPreview();
      Uri? opened;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: PreliminarySummaryPreviewSection(
                preview: preview,
                onOpenSource: (uri) => opened = uri,
              ),
            ),
          ),
        ),
      );
      expect(find.text('Preview — not published'), findsOneWidget);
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

  testWidgets('keeps a long source label usable on a narrow screen', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(320, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final label = ('Synthetic source ' * 10).trim();
    final preview = syntheticPreview(label: label);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: PreliminarySummaryPreviewSection(
              preview: preview,
              onOpenSource: (_) {},
            ),
          ),
        ),
      ),
    );
    expect(find.byTooltip('example.test · $label'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
