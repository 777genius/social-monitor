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
  int metadataStatus = HttpStatus.ok;
  bool omitPublications = false;
  String metadataDigest = 'a' * 64;
  Completer<void>? preliminaryResponseGate;
  final _publicationDays = <String, String>{};

  String get baseUrl => 'http://${server.address.address}:${server.port}';

  List<HttpRequest> get preliminaryRequests => requests
      .where(
        (request) =>
            request.uri.queryParameters.containsKey('preliminaryLocalDay') ||
            request.uri.path.startsWith('/preliminary-publications/'),
      )
      .toList(growable: false);

  List<HttpRequest> get metadataRequests => requests
      .where(
        (request) =>
            request.uri.path == '/reader-summaries' &&
            request.uri.queryParameters.containsKey('preliminaryLocalDay'),
      )
      .toList(growable: false);

  List<HttpRequest> get publicationRequests => requests
      .where(
        (request) => request.uri.path.startsWith('/preliminary-publications/'),
      )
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
    final preliminaryDay = request.uri.queryParameters['preliminaryLocalDay'];
    if (request.uri.path == '/reader-summaries' && preliminaryDay != null) {
      final day = preliminaryDay;
      status = metadataStatus;
      final id = 'synthetic-main-publication-$day';
      final hasPublication =
          !omitPublications &&
          request.uri.queryParameters['timezone'] == 'Europe/Kyiv';
      if (hasPublication) _publicationDays[id] = day;
      body = {
        'items': <Object?>[],
        'preliminaryPublications': [
          if (hasPublication)
            {
              'interestId': 'synthetic-interest',
              'publicationId': id,
              'localDay': day,
              'timezone': 'Europe/Kyiv',
              'digest': metadataDigest,
            },
        ],
      };
      final gate = preliminaryResponseGate;
      if (gate != null) await gate.future;
    } else if (request.uri.path.startsWith('/preliminary-publications/')) {
      status = preliminaryStatus;
      final gate = preliminaryResponseGate;
      if (gate != null) await gate.future;
      final id = request.uri.pathSegments.last;
      final day = _publicationDays[id];
      if (day == null) status = HttpStatus.notFound;
      if (status == HttpStatus.ok) body = _publication(day!, id);
    }
    request.response
      ..statusCode = status
      ..headers.contentType = ContentType.json
      ..write(jsonEncode(body));
    await request.response.close();
  }

  Map<String, Object?> _publication(String day, String id) {
    final midnight = DateTime.parse('${day}T00:00:00Z');
    final startedAt = midnight.subtract(const Duration(hours: 2));
    return {
      'kind': 'published_preliminary',
      'publicationId': id,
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
