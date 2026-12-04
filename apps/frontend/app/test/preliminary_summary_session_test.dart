import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_app/src/app/social_monitor_app.dart';
import 'package:social_monitor_app/src/composition/app_composition_root.dart';
import 'package:social_monitor_app/src/composition/app_runtime.dart';
import 'package:social_monitor_app/src/routing/preliminary_summary_route.dart';
import 'package:social_monitor_generated_api/social_monitor_generated_api.dart'
    as generated;
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

class _SessionHttpBinding extends AutomatedTestWidgetsFlutterBinding {
  @override
  bool get overrideHttpClient => false;
}

void main() {
  _SessionHttpBinding();

  testWidgets(
    'clears preliminary text when the actor changes in the same workspace',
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
      addTearDown(() => server.close(force: true));
      var denied = false;
      final authorizations = <String?>[];
      server.listen((request) {
        authorizations.add(request.headers.value('authorization'));
        request.response
          ..statusCode = denied ? HttpStatus.forbidden : HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(denied ? {'statusCode': 403} : _publication()));
        unawaited(request.response.close());
      });
      var currentAuthorization = 'Bearer synthetic-first';
      generated.GeneratedApiRuntime transport({String? authorization}) =>
          generated.createGeneratedApiRuntime(
            generated.GeneratedApiConfiguration(
              baseUrl: 'http://${server.address.address}:${server.port}',
              authorizationProvider: () =>
                  authorization ?? currentAuthorization,
              workspaceRoleProvider: () => 'viewer',
              receiveTimeout: const Duration(seconds: 5),
            ),
          );
      final first = transport();
      addTearDown(() {
        first.close(force: true);
      });
      final compositions = <AppCompositionRoot>[];
      AppCompositionRoot composition(generated.GeneratedApiRuntime api) {
        final value = AppCompositionRoot.production(
          runtime: AppShellRuntime.connected(
            workspace: _workspace,
            generatedApiRuntime: api,
            session: const AppSessionSnapshot(
              isSignedIn: true,
              isRestoring: false,
              userId: 'synthetic-first',
              userLabel: 'Synthetic reader',
              userRole: 'user',
            ),
          ),
          initialLocation: _address.uri.toString(),
        );
        compositions.add(value);
        return value;
      }

      final original = composition(first);
      await tester.pumpWidget(SocialMonitorApp(composition: original));
      await _waitFor(tester, find.text('Previous actor content'));
      expect(authorizations, ['Bearer synthetic-first']);
      denied = true;
      currentAuthorization = 'Bearer synthetic-second';
      original.runtimeController.restoreAuthSession(
        userId: 'synthetic-second',
        userLabel: 'Next synthetic reader',
        userRole: 'user',
        selectedWorkspace: _workspace,
        availableWorkspaces: const [_workspace],
      );
      await tester.pump();
      expect(find.text('Previous actor content'), findsNothing);
      await _waitFor(tester, find.text('Access unavailable'));
      expect(authorizations, [
        'Bearer synthetic-first',
        'Bearer synthetic-second',
      ]);
      expect(find.text('Previous actor content'), findsNothing);
      first.close(force: true);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
      for (final value in compositions) {
        value.router.dispose();
        value.runtimeController.dispose();
        value.themeModeController.dispose();
      }
    },
  );
}

Future<void> _waitFor(WidgetTester tester, Finder finder) async {
  for (var attempt = 0; attempt < 100; attempt += 1) {
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 50)),
    );
    await tester.pump(const Duration(milliseconds: 50));
    if (finder.evaluate().isNotEmpty) return;
  }
  expect(finder, findsOneWidget);
}

const _workspace = AppWorkspaceSnapshot(
  tenantName: 'Synthetic tenant',
  workspaceName: 'Synthetic workspace',
  workspaceRole: 'viewer',
  statusLabel: 'Active',
  scope: WorkspaceScope(
    tenantId: '00000000-0000-7000-8000-000000000001',
    workspaceId: '00000000-0000-7000-8000-000000000002',
  ),
);
const _address = PreliminarySummaryRoute(
  interestId: '00000000-0000-7000-8000-000000000003',
  localDay: '2026-11-26',
  timezone: 'Europe/Kyiv',
);

Map<String, Object?> _publication() => {
  'kind': 'published_preliminary',
  'publicationId': '00000000-0000-7000-8000-000000000004',
  'digest': 'a' * 64,
  'edition': {
    'schemaVersion': 'preliminary-summary-edition-v1',
    'tenantId': _workspace.scope!.tenantId,
    'workspaceId': _workspace.scope!.workspaceId,
    'interestId': _address.interestId,
    'localDay': _address.localDay,
    'timezone': _address.timezone,
    'periodStartedAt': '2026-11-25T22:00:00.000Z',
    'periodEndedAt': '2026-11-26T22:00:00.000Z',
    'reviewerId': 'synthetic-reviewer',
    'reviewedAt': '2026-12-03T12:00:00.000Z',
    'provenance': 'editorially_prepared_preliminary',
    'assessment': 'not_jev_assessed',
    'coverage': 'incomplete',
    'coverageDisclosure': 'Synthetic incomplete coverage.',
    'title': 'Previous actor content',
    'claims': [
      {
        'text': 'Synthetic reviewed text.',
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
