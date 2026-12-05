import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:modularity_flutter/modularity_flutter.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_generated_api/social_monitor_generated_api.dart'
    as generated;
import 'package:social_monitor_summaries/social_monitor_summaries.dart';

import 'support/preliminary_summary_discovery_http_fixture.dart';

class _DiscoveryHttpTestBinding extends AutomatedTestWidgetsFlutterBinding {
  @override
  bool get overrideHttpClient => false;
}

void main() {
  _DiscoveryHttpTestBinding();

  // Regression: public discovery must use only the supported reader metadata
  // and exact publication read, independently of AI or private interest lists.
  testWidgets(
    'public main discovers verified metadata and clears denied or withdrawn editions',
    (tester) async {
      final harness = await _start(tester);
      final fixture = harness.fixture;
      await _waitFor(
        tester,
        () => _hasText('Synthetic main-page editorial review'),
        fixture,
      );
      expect(find.text('Published preliminary summary'), findsOneWidget);
      expect(find.text('Incomplete coverage'), findsOneWidget);
      expect(find.text('Not assessed by Jev'), findsOneWidget);
      expect(
        find.text('<b>Synthetic main-page plain claim</b>'),
        findsOneWidget,
      );
      expect(find.text('Synthetic topic'), findsNothing);
      expect(fixture.preliminaryRequests, hasLength(3));
      final now = DateTime.now().toUtc();
      final day = DateTime.utc(
        now.year,
        now.month,
        now.day,
      ).subtract(const Duration(days: 1)).toIso8601String().substring(0, 10);
      expect(fixture.metadataRequests, hasLength(2));
      expect(
        fixture.metadataRequests.map((r) => r.uri.queryParameters['timezone']),
        ['UTC', 'Europe/Kyiv'],
      );
      for (final request in fixture.metadataRequests) {
        expect(request.uri.queryParameters['preliminaryLocalDay'], day);
        expect(request.uri.queryParameters, isNot(contains('interestId')));
        expect(request.uri.queryParameters, isNot(contains('query')));
      }
      final exact = fixture.publicationRequests.single;
      expect(
        exact.uri.path,
        '/preliminary-publications/synthetic-main-publication-$day',
      );
      expect(exact.uri.queryParameters, {'interestId': 'synthetic-interest'});
      expect(
        fixture.requests.where((r) => r.uri.path == '/interests'),
        isEmpty,
      );
      expect(
        fixture.requests.where(
          (r) => r.uri.path == '/preliminary-publication-days',
        ),
        isEmpty,
      );
      final source = find.text('example.test · Source 1');
      await tester.ensureVisible(source);
      await tester.tap(source);
      await tester.pump();
      expect(harness.opened, [Uri.parse('https://example.test/main-source')]);

      fixture.preliminaryStatus = HttpStatus.forbidden;
      final gate = Completer<void>();
      fixture.preliminaryResponseGate = gate;
      final refresh = find.byTooltip('Refresh preliminary editions');
      await tester.ensureVisible(refresh);
      await tester.tap(refresh);
      await tester.pump();
      expect(find.text('Synthetic main-page editorial review'), findsNothing);
      expect(find.text('<b>Synthetic main-page plain claim</b>'), findsNothing);
      gate.complete();
      fixture.preliminaryResponseGate = null;
      await _waitFor(
        tester,
        () => _hasText('Preliminary editions access unavailable'),
        fixture,
      );
      expect(find.text('Published preliminary summary'), findsNothing);

      fixture.preliminaryStatus = HttpStatus.notFound;
      await _retry(tester, 'Preliminary editions access unavailable');
      await _waitFor(
        tester,
        () =>
            fixture.preliminaryRequests.length == 9 &&
            find.byType(LinearProgressIndicator).evaluate().isEmpty,
        fixture,
      );
      expect(find.text('Synthetic main-page editorial review'), findsNothing);
      expect(
        find.text('Preliminary editions access unavailable'),
        findsNothing,
      );
      expect(find.text('Preliminary editions unavailable'), findsNothing);
      expect(find.byTooltip('Refresh preliminary editions'), findsOneWidget);
      _expectScopedReads(fixture);
      expect(tester.takeException(), isNull);
      harness.runtime.close(force: true);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );

  testWidgets(
    'metadata permission and digest failures never expose publication text; empty metadata is absence',
    (tester) async {
      final harness = await _start(
        tester,
        metadataStatus: HttpStatus.forbidden,
      );
      final fixture = harness.fixture;
      await _waitFor(
        tester,
        () => _hasText('Preliminary editions access unavailable'),
        fixture,
      );
      expect(fixture.publicationRequests, isEmpty);
      expect(find.text('Synthetic main-page editorial review'), findsNothing);

      fixture.metadataStatus = HttpStatus.ok;
      fixture.metadataDigest = 'c' * 64;
      await _retry(tester, 'Preliminary editions access unavailable');
      await _waitFor(
        tester,
        () => _hasText('Preliminary editions unavailable'),
        fixture,
      );
      expect(fixture.publicationRequests, hasLength(1));
      expect(find.text('Synthetic main-page editorial review'), findsNothing);
      expect(find.text('example.test · Source 1'), findsNothing);

      fixture.omitPublications = true;
      final metadataCount = fixture.metadataRequests.length;
      await _retry(tester, 'Preliminary editions unavailable');
      await _waitFor(
        tester,
        () =>
            fixture.metadataRequests.length == metadataCount + 2 &&
            find.byType(LinearProgressIndicator).evaluate().isEmpty,
        fixture,
      );
      expect(fixture.publicationRequests, hasLength(1));
      expect(find.text('Preliminary editions unavailable'), findsNothing);
      expect(
        find.text('Preliminary editions access unavailable'),
        findsNothing,
      );
      expect(find.text('Published preliminary summary'), findsNothing);
      expect(find.byTooltip('Refresh preliminary editions'), findsOneWidget);

      // A publication arriving after an empty read can be discovered in place.
      fixture.omitPublications = false;
      fixture.metadataDigest = 'a' * 64;
      final refresh = find.byTooltip('Refresh preliminary editions');
      await tester.ensureVisible(refresh);
      await tester.tap(refresh);
      await _waitFor(
        tester,
        () => _hasText('Synthetic main-page editorial review'),
        fixture,
      );
      expect(fixture.publicationRequests, hasLength(2));
      expect(find.text('No preliminary editions for this day.'), findsNothing);
      _expectScopedReads(fixture);
      expect(tester.takeException(), isNull);
      harness.runtime.close(force: true);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );
}

bool _hasText(String text) => find.text(text).evaluate().isNotEmpty;

Future<void> _retry(WidgetTester tester, String title) async {
  final problem = find.widgetWithText(AppInlineProblem, title);
  final retry = find.descendant(of: problem, matching: find.byType(AppButton));
  await tester.ensureVisible(retry);
  await tester.tap(retry);
}

void _expectScopedReads(PreliminaryDiscoveryHttpFixture fixture) {
  expect(fixture.requests.where((r) => r.uri.path == '/interests'), isEmpty);
  for (final request in fixture.requests) {
    expect(request.method, 'GET');
    expect(
      request.headers.value('x-tenant-id'),
      preliminaryDiscoveryScope.tenantId,
    );
    expect(
      request.headers.value('x-workspace-id'),
      preliminaryDiscoveryScope.workspaceId,
    );
    expect(request.headers.value('authorization'), 'Bearer test');
    expect(request.headers.value('x-workspace-role'), 'viewer');
  }
}

Future<
  ({
    PreliminaryDiscoveryHttpFixture fixture,
    List<Uri> opened,
    generated.GeneratedApiRuntime runtime,
  })
>
_start(WidgetTester tester, {int metadataStatus = HttpStatus.ok}) async {
  tester.view.physicalSize = const Size(1100, 1200);
  tester.view.devicePixelRatio = 1;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
  final server = (await tester.runAsync(
    () => HttpServer.bind(InternetAddress.loopbackIPv4, 0),
  ))!;
  final fixture = PreliminaryDiscoveryHttpFixture(server)
    ..metadataStatus = metadataStatus;
  fixture.listen();
  addTearDown(() => server.close(force: true));
  final runtime = generated.createGeneratedApiRuntime(
    generated.GeneratedApiConfiguration(
      baseUrl: fixture.baseUrl,
      authorizationProvider: () => 'Bearer test',
      workspaceRoleProvider: () => 'viewer',
      receiveTimeout: const Duration(seconds: 5),
    ),
  );
  addTearDown(() => runtime.close(force: true));
  final opened = <Uri>[];
  final observer = RouteObserver<ModalRoute<dynamic>>();
  final theme = AppTheme.light();
  await tester.pumpWidget(
    ModularityRoot(
      observer: observer,
      child: AppHeadlessScope(
        theme: theme,
        appBuilder: (overlayBuilder) => MaterialApp(
          theme: theme,
          builder: overlayBuilder,
          navigatorObservers: [observer],
          home: Scaffold(
            body: PublishedSummariesFeatureRoute.generatedApi(
              generatedApiRuntime: runtime,
              scope: preliminaryDiscoveryScope,
              preliminaryTimezones: const ['UTC', 'Europe/Kyiv'],
              onOpenReaderSource: opened.add,
            ),
          ),
        ),
      ),
    ),
  );
  return (fixture: fixture, opened: opened, runtime: runtime);
}

Future<void> _waitFor(
  WidgetTester tester,
  bool Function() ready,
  PreliminaryDiscoveryHttpFixture fixture,
) async {
  for (var attempt = 0; attempt < 100; attempt += 1) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pump(const Duration(milliseconds: 50));
    if (ready()) return;
  }
  fail(
    'Synthetic discovery did not settle. Requests: '
    '${fixture.requests.map((request) => request.uri).join(', ')}; '
    'text: ${tester.widgetList<Text>(find.byType(Text)).map((text) => text.data).join(' | ')}',
  );
}
