import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:modularity_flutter/modularity_flutter.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_generated_api/social_monitor_generated_api.dart'
    as generated;
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/social_monitor_summaries.dart';

// Flutter's documented binding option permits this synthetic loopback transport.
class _PreliminaryHttpTestBinding extends AutomatedTestWidgetsFlutterBinding {
  @override
  bool get overrideHttpClient => false;
}

void main() {
  _PreliminaryHttpTestBinding();

  testWidgets(
    'public preliminary route reads day/id with session auth and clears denied text',
    (tester) async {
      tester.view.physicalSize = const Size(1100, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });
      final server = (await tester.runAsync(
        () => HttpServer.bind(InternetAddress.loopbackIPv4, 0),
      ))!;
      final requests = <HttpRequest>[];
      var status = HttpStatus.ok;
      server.listen((request) {
        requests.add(request);
        request.response
          ..statusCode = status
          ..headers.contentType = ContentType.json
          ..write(
            jsonEncode(
              status == HttpStatus.ok
                  ? _publication()
                  : {
                      'statusCode': status,
                      'message': 'Synthetic unavailable response',
                    },
            ),
          );
        unawaited(request.response.close());
      });
      addTearDown(() => server.close(force: true));
      final runtime = generated.createGeneratedApiRuntime(
        generated.GeneratedApiConfiguration(
          baseUrl: 'http://${server.address.address}:${server.port}',
          authorizationProvider: () => 'Bearer test',
          workspaceRoleProvider: () => 'viewer',
          receiveTimeout: const Duration(seconds: 5),
        ),
      );
      addTearDown(() => runtime.close(force: true));
      final opened = <Uri>[];
      final observer = RouteObserver<ModalRoute<dynamic>>();
      Widget app({String? publicationId}) {
        final theme = AppTheme.light();
        return ModularityRoot(
          observer: observer,
          child: AppHeadlessScope(
            theme: theme,
            appBuilder: (overlayBuilder) => MaterialApp(
              theme: theme,
              builder: overlayBuilder,
              navigatorObservers: [observer],
              home: Scaffold(
                body: PreliminarySummariesFeatureRoute.generatedApi(
                  generatedApiRuntime: runtime,
                  scope: _scope,
                  interestId: 'synthetic-interest',
                  localDay: '2026-11-26',
                  timezone: 'Europe/Kyiv',
                  publicationId: publicationId,
                  onOpenReaderSource: opened.add,
                ),
              ),
            ),
          ),
        );
      }

      await tester.pumpWidget(app());
      await _waitFor(
        tester,
        find.text('Published preliminary summary'),
        requests,
      );
      expect(requests, hasLength(1));
      expect(requests.single.uri.path, '/preliminary-publication-days');
      expect(requests.single.uri.queryParameters, {
        'interestId': 'synthetic-interest',
        'localDay': '2026-11-26',
        'timezone': 'Europe/Kyiv',
      });
      expect(find.text('Incomplete coverage'), findsOneWidget);
      expect(find.text('Not assessed by Jev'), findsOneWidget);
      expect(find.text('<b>Synthetic plain text</b>'), findsOneWidget);
      await tester.tap(find.text('example.test · Source 1'));
      await tester.pump();
      expect(opened, [Uri.parse('https://example.test/source')]);

      await tester.pumpWidget(app(publicationId: 'synthetic-publication'));
      await _waitFor(
        tester,
        find.text('Published preliminary summary'),
        requests,
      );
      expect(requests, hasLength(2));
      expect(
        requests.last.uri.path,
        '/preliminary-publications/synthetic-publication',
      );
      expect(requests.last.uri.queryParameters, {
        'interestId': 'synthetic-interest',
      });

      status = HttpStatus.forbidden;
      await tester.tap(find.text('Refresh'));
      await tester.pump();
      expect(find.text('Synthetic published review'), findsNothing);
      await _waitFor(tester, find.text('Access unavailable'), requests);
      expect(find.text('<b>Synthetic plain text</b>'), findsNothing);

      status = HttpStatus.notFound;
      await tester.tap(find.byType(AppButton));
      await _waitFor(
        tester,
        find.text('Preliminary summary unavailable'),
        requests,
      );
      expect(find.text('Published preliminary summary'), findsNothing);
      expect(requests, hasLength(4));
      for (final request in requests) {
        expect(request.method, 'GET');
        expect(request.headers.value('x-tenant-id'), _scope.tenantId);
        expect(request.headers.value('x-workspace-id'), _scope.workspaceId);
        expect(request.headers.value('authorization'), 'Bearer test');
        expect(request.headers.value('x-workspace-role'), 'viewer');
      }
      runtime.close(force: true);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );
}

Future<void> _waitFor(
  WidgetTester tester,
  Finder finder,
  List<HttpRequest> requests,
) async {
  for (var attempt = 0; attempt < 100; attempt += 1) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pump(const Duration(milliseconds: 50));
    if (finder.evaluate().isNotEmpty) return;
  }
  expect(
    finder,
    findsOneWidget,
    reason:
        'Requests: ${requests.length}; text: ${tester.widgetList<Text>(find.byType(Text)).map((text) => text.data).join(' | ')}',
  );
}

const _scope = WorkspaceScope(
  tenantId: 'synthetic-tenant',
  workspaceId: 'synthetic-workspace',
);

Map<String, Object?> _publication() => {
  'kind': 'published_preliminary',
  'publicationId': 'synthetic-publication',
  'digest': 'a' * 64,
  'edition': {
    'schemaVersion': 'preliminary-summary-edition-v1',
    'tenantId': _scope.tenantId,
    'workspaceId': _scope.workspaceId,
    'interestId': 'synthetic-interest',
    'localDay': '2026-11-26',
    'timezone': 'Europe/Kyiv',
    'periodStartedAt': '2026-11-25T22:00:00.000Z',
    'periodEndedAt': '2026-11-26T22:00:00.000Z',
    'reviewerId': 'another-synthetic-reviewer',
    'reviewedAt': '2026-12-03T12:00:00.000Z',
    'provenance': 'editorially_prepared_preliminary',
    'assessment': 'not_jev_assessed',
    'coverage': 'incomplete',
    'coverageDisclosure': 'Synthetic incomplete coverage.',
    'title': 'Synthetic published review',
    'claims': [
      {
        'text': '<b>Synthetic plain text</b>',
        'supportingLinks': <Object?>[],
        'citations': [
          {
            'feedItemId': 'synthetic-feed',
            'sourceItemId': 'synthetic-source',
            'sourceBindingId': 'synthetic-binding',
            'sourceRevisionSha256': 'b' * 64,
            'url': 'https://example.test/source',
          },
        ],
      },
    ],
  },
};
