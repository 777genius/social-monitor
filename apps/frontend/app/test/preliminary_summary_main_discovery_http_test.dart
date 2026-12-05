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

  // Fails if the actual public main route omits discovery, depends on an AI
  // publication, drops scope, or retains text after access is denied.
  testWidgets(
    'public main discovers editorial editions without AI and clears denied or absent text',
    (tester) async {
      tester.view.physicalSize = const Size(1100, 1200);
      tester.view.devicePixelRatio = 1;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });
      final server = (await tester.runAsync(
        () => HttpServer.bind(InternetAddress.loopbackIPv4, 0),
      ))!;
      final fixture = PreliminaryDiscoveryHttpFixture(server)..listen();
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
      final now = DateTime.now().toUtc();
      final expectedDay = DateTime.utc(
        now.year,
        now.month,
        now.day,
      ).subtract(const Duration(days: 1)).toIso8601String().substring(0, 10);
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
      await _waitFor(
        tester,
        () => find
            .text('Synthetic main-page editorial review')
            .evaluate()
            .isNotEmpty,
        fixture,
      );
      expect(find.text('Published preliminary summary'), findsOneWidget);
      expect(find.text('Incomplete coverage'), findsOneWidget);
      expect(find.text('Not assessed by Jev'), findsOneWidget);
      expect(
        find.text('<b>Synthetic main-page plain claim</b>'),
        findsOneWidget,
      );
      expect(find.text('Synthetic topic'), findsOneWidget);
      expect(find.text('Archived synthetic topic'), findsNothing);
      expect(fixture.preliminaryRequests, hasLength(2));
      expect(
        fixture.preliminaryRequests.map(
          (request) => request.uri.queryParameters,
        ),
        [
          {
            'interestId': 'synthetic-interest',
            'localDay': expectedDay,
            'timezone': 'UTC',
          },
          {
            'interestId': 'synthetic-interest',
            'localDay': expectedDay,
            'timezone': 'Europe/Kyiv',
          },
        ],
      );
      expect(
        fixture.requests
            .where((request) => request.uri.path == '/interests')
            .single
            .uri
            .queryParameters,
        {'limit': '21'},
      );
      final source = find.text('example.test · Source 1');
      await tester.ensureVisible(source);
      await tester.tap(source);
      await tester.pump();
      expect(opened, [Uri.parse('https://example.test/main-source')]);

      fixture.preliminaryStatus = HttpStatus.forbidden;
      final deniedResponse = Completer<void>();
      fixture.preliminaryResponseGate = deniedResponse;
      final refresh = find.byTooltip('Refresh preliminary editions');
      await tester.ensureVisible(refresh);
      await tester.tap(refresh);
      await tester.pump();
      expect(find.text('Synthetic main-page editorial review'), findsNothing);
      expect(find.text('<b>Synthetic main-page plain claim</b>'), findsNothing);
      deniedResponse.complete();
      fixture.preliminaryResponseGate = null;
      await _waitFor(
        tester,
        () => find
            .text('Preliminary editions access unavailable')
            .evaluate()
            .isNotEmpty,
        fixture,
      );
      expect(find.text('Published preliminary summary'), findsNothing);

      fixture.preliminaryStatus = HttpStatus.notFound;
      final problem = find.widgetWithText(
        AppInlineProblem,
        'Preliminary editions access unavailable',
      );
      final retry = find.descendant(of: problem, matching: find.text('Retry'));
      await tester.ensureVisible(retry);
      await tester.tap(retry);
      await _waitFor(
        tester,
        () =>
            fixture.preliminaryRequests.length == 6 &&
            find.byType(LinearProgressIndicator).evaluate().isEmpty,
        fixture,
      );
      expect(find.text('Published preliminary summary'), findsNothing);
      expect(find.text('Synthetic main-page editorial review'), findsNothing);
      expect(
        find.text('Preliminary editions access unavailable'),
        findsNothing,
      );
      expect(find.text('Preliminary editions unavailable'), findsNothing);
      expect(find.byTooltip('Refresh preliminary editions'), findsNothing);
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
      expect(tester.takeException(), isNull);
      runtime.close(force: true);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );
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
