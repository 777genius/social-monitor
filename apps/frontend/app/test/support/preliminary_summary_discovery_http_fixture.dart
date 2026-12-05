import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

const preliminaryDiscoveryScope = WorkspaceScope(
  tenantId: 'synthetic-tenant',
  workspaceId: 'synthetic-workspace',
);

/// Synthetic transport only: no provider, model or production API calls.
final class PreliminaryDiscoveryHttpFixture {
  PreliminaryDiscoveryHttpFixture(this.server);

  final HttpServer server;
  final requests = <HttpRequest>[];
  int preliminaryStatus = HttpStatus.ok;
  Completer<void>? preliminaryResponseGate;

  String get baseUrl => 'http://${server.address.address}:${server.port}';

  List<HttpRequest> get preliminaryRequests => requests
      .where((request) => request.uri.path == '/preliminary-publication-days')
      .toList(growable: false);

  void listen() {
    server.listen((request) => unawaited(_respond(request)));
  }

  Future<void> _respond(HttpRequest request) async {
    requests.add(request);
    request.response.headers
      ..set('access-control-allow-origin', 'http://127.0.0.1:53217')
      ..set('access-control-allow-methods', 'GET, OPTIONS')
      ..set(
        'access-control-allow-headers',
        request.headers.value('access-control-request-headers') ??
            'authorization, content-type, x-tenant-id, x-workspace-id, x-workspace-role',
      );
    if (request.method == 'OPTIONS') {
      request.response.statusCode = HttpStatus.noContent;
      await request.response.close();
      return;
    }
    var status = HttpStatus.notFound;
    Object body = {'message': 'Synthetic endpoint unavailable'};
    if (request.uri.path == '/interests') {
      status = HttpStatus.ok;
      body = {
        'interests': [
          _interest('synthetic-interest', 'Synthetic topic', 'active'),
          _interest(
            'synthetic-archived',
            'Archived synthetic topic',
            'archived',
          ),
        ],
      };
    } else if (request.uri.path == '/preliminary-publication-days' &&
        request.uri.queryParameters['timezone'] == 'Europe/Kyiv') {
      status = preliminaryStatus;
      final gate = preliminaryResponseGate;
      if (gate != null) await gate.future;
      if (status == HttpStatus.ok) {
        body = _publication(request.uri.queryParameters['localDay']!);
      }
    }
    request.response
      ..statusCode = status
      ..headers.contentType = ContentType.json
      ..write(jsonEncode(body));
    await request.response.close();
  }

  Map<String, Object?> _interest(String id, String name, String status) => {
    'id': id,
    'name': name,
    'query': 'synthetic query',
    'status': status,
    'tenantId': preliminaryDiscoveryScope.tenantId,
    'workspaceId': preliminaryDiscoveryScope.workspaceId,
    'createdAt': '2026-11-01T00:00:00.000Z',
  };

  Map<String, Object?> _publication(String day) {
    final midnight = DateTime.parse('${day}T00:00:00Z');
    final startedAt = midnight.subtract(const Duration(hours: 2));
    return {
      'kind': 'published_preliminary',
      'publicationId': 'synthetic-main-publication',
      'digest': 'a' * 64,
      'edition': {
        'schemaVersion': 'preliminary-summary-edition-v1',
        'tenantId': preliminaryDiscoveryScope.tenantId,
        'workspaceId': preliminaryDiscoveryScope.workspaceId,
        'interestId': 'synthetic-interest',
        'localDay': day,
        'timezone': 'Europe/Kyiv',
        'periodStartedAt': startedAt.toIso8601String(),
        'periodEndedAt': startedAt
            .add(const Duration(days: 1))
            .toIso8601String(),
        'reviewerId': 'synthetic-reviewer',
        'reviewedAt': '2026-12-03T12:00:00.000Z',
        'provenance': 'editorially_prepared_preliminary',
        'assessment': 'not_jev_assessed',
        'coverage': 'incomplete',
        'coverageDisclosure': 'Synthetic incomplete coverage.',
        'title': 'Synthetic main-page editorial review',
        'claims': [
          {
            'text': '<b>Synthetic main-page plain claim</b>',
            'supportingLinks': <Object?>[],
            'citations': [
              {
                'feedItemId': 'synthetic-feed',
                'sourceItemId': 'synthetic-source',
                'sourceBindingId': 'synthetic-binding',
                'sourceRevisionSha256': 'b' * 64,
                'url': 'https://example.test/main-source',
              },
            ],
          },
        ],
      },
    };
  }
}
