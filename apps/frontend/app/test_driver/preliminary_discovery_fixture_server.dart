import 'dart:convert';
import 'dart:io';

import '../test/support/preliminary_summary_discovery_http_fixture.dart';

/// Loopback-only API for the explicitly synthetic Marionette qualification.
Future<void> main() async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  final fixture = PreliminaryDiscoveryHttpFixture(server)..listen();
  stdout.writeln('SYNTHETIC_API_BASE_URL=${fixture.baseUrl}');
  stdout.writeln(
    'Controls: status 200|403|404; metadata empty|present; requests; q',
  );
  await for (final command
      in stdin.transform(utf8.decoder).transform(const LineSplitter())) {
    if (command == 'q') break;
    if (command == 'requests') {
      stdout.writeln(
        jsonEncode([
          for (final request in fixture.requests)
            {
              'method': request.method,
              'path': request.uri.path,
              'query': request.uri.queryParameters,
              'tenantId': request.headers.value('x-tenant-id'),
              'workspaceId': request.headers.value('x-workspace-id'),
              'responseStatus': request.response.statusCode,
            },
        ]),
      );
    } else if (command == 'metadata empty' || command == 'metadata present') {
      fixture.omitPublications = command == 'metadata empty';
      stdout.writeln('SYNTHETIC_METADATA_EMPTY=${fixture.omitPublications}');
    } else if (command.startsWith('status ')) {
      final status = int.tryParse(command.substring(7));
      if ({200, 403, 404}.contains(status)) {
        fixture.preliminaryStatus = status!;
        stdout.writeln('SYNTHETIC_PRELIMINARY_STATUS=$status');
      }
    }
  }
  await server.close(force: true);
}
