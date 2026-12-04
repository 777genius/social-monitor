import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_published_preliminary_summary_use_case.dart';
import 'package:social_monitor_summaries/src/application/use_cases/open_reader_source_use_case.dart';
import 'package:social_monitor_summaries/src/infrastructure/data_sources/callback_reader_source_launcher.dart';
import 'package:social_monitor_summaries/src/presentation/pages/published_preliminary_summary_page.dart';
import 'package:social_monitor_summaries/src/presentation/stores/published_preliminary_summary_store.dart';

import '../../support/published_preliminary_summary_fixture.dart';

void main() {
  testWidgets(
    'renders the server publication, source host and revoked-access state',
    (tester) async {
      final catalog = DeferredPreliminaryCatalog();
      final opened = <Uri>[];
      final store = PublishedPreliminarySummaryStore(
        load: LoadPublishedPreliminarySummaryUseCase(catalog),
        openReaderSource: OpenReaderSourceUseCase(
          CallbackReaderSourceLauncher(opened.add),
        ),
      );
      addTearDown(store.dispose);
      await tester.pumpWidget(
        _app(
          PublishedPreliminarySummaryPage(
            store: store,
            query: preliminaryQuery(),
          ),
        ),
      );
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      catalog.pending.single.complete(Result.success(preliminarySummary()));
      await tester.pumpAndSettle();
      expect(find.text('Published preliminary summary'), findsOneWidget);
      expect(find.text('Preview — not published'), findsNothing);
      expect(find.text('Not assessed by Jev'), findsOneWidget);
      await tester.tap(find.text('example.test · Source 1'));
      expect(opened.single.host, 'example.test');
      await tester.tap(find.text('Refresh'));
      await tester.pump();
      expect(find.text('Synthetic reviewed claim.'), findsNothing);
      catalog.pending.last.complete(
        const Result.failure(ForbiddenFailure(message: 'Access revoked')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Access unavailable'), findsOneWidget);
      expect(find.text('Synthetic reviewed claim.'), findsNothing);
    },
  );

  testWidgets(
    'a changed address loads again and a missing publication stays empty',
    (tester) async {
      final catalog = DeferredPreliminaryCatalog();
      final store = PublishedPreliminarySummaryStore(
        load: LoadPublishedPreliminarySummaryUseCase(catalog),
        openReaderSource: OpenReaderSourceUseCase(
          CallbackReaderSourceLauncher((_) {}),
        ),
      );
      addTearDown(store.dispose);
      Widget page(String day) => _app(
        PublishedPreliminarySummaryPage(
          store: store,
          query: preliminaryQuery(localDay: day),
        ),
      );
      await tester.pumpWidget(page('2026-11-26'));
      await tester.pumpWidget(page('2026-11-27'));
      expect(catalog.queries.last.address.localDay, '2026-11-27');
      catalog.pending[0].complete(
        Result.success(preliminarySummary(title: 'Previous day')),
      );
      catalog.pending[1].complete(
        const Result.failure(NotFoundFailure(message: 'Missing')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Previous day'), findsNothing);
      expect(find.text('Preliminary summary unavailable'), findsOneWidget);
      expect(find.text('Generate'), findsNothing);
    },
  );
}

Widget _app(Widget child) {
  final theme = AppTheme.light();
  return AppHeadlessScope(
    theme: theme,
    appBuilder: (overlayBuilder) => MaterialApp(
      theme: theme,
      builder: overlayBuilder,
      home: Scaffold(body: child),
    ),
  );
}
