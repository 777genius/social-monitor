import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_app/src/routing/preliminary_summary_route.dart';

void main() {
  const address = PreliminarySummaryRoute(
    interestId: '00000000-0000-7000-8000-000000000003',
    localDay: '2026-11-26',
    timezone: 'Europe/Kyiv',
  );

  test(
    'round trips the exact day and optional publication without scope in URL',
    () {
      final parsed = PreliminarySummaryRoute.tryParse(address.uri)!;
      expect(parsed.interestId, address.interestId);
      expect(parsed.localDay, address.localDay);
      expect(parsed.timezone, address.timezone);
      expect(parsed.publicationId, isNull);
      final byId = address.uri.replace(
        queryParameters: {
          ...address.uri.queryParameters,
          'publicationId': '00000000-0000-7000-8000-000000000009',
        },
      );
      expect(
        PreliminarySummaryRoute.tryParse(byId)!.publicationId,
        '00000000-0000-7000-8000-000000000009',
      );
    },
  );

  test('rejects missing, duplicate, invalid and foreign-scope query input', () {
    for (final uri in [
      Uri(path: PreliminarySummaryRoute.contract.path),
      Uri.parse('${address.uri}&localDay=2026-11-27'),
      address.uri.replace(path: '/summaries/elsewhere'),
      for (final change in [
        {'localDay': '2026-02-30'},
        {'localDay': '2026-1-2'},
        {'timezone': ''},
        {'interestId': '../wrong'},
        {'publicationId': '../wrong'},
        {'workspaceId': 'other'},
      ])
        address.uri.replace(
          queryParameters: {...address.uri.queryParameters, ...change},
        ),
    ]) {
      expect(PreliminarySummaryRoute.tryParse(uri), isNull);
    }
  });
}
