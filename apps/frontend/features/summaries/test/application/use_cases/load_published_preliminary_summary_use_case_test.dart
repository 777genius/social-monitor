import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_published_preliminary_summary_use_case.dart';
import 'package:social_monitor_summaries/src/domain/entities/published_preliminary_summary.dart';

import '../../support/published_preliminary_summary_fixture.dart';

void main() {
  test('rejects malformed addresses before a catalog call', () async {
    final catalog = DeferredPreliminaryCatalog();
    final load = LoadPublishedPreliminarySummaryUseCase(catalog);
    for (final query in [
      preliminaryQuery(localDay: '2026-02-30'),
      preliminaryQuery(workspaceId: ''),
      preliminaryQuery(publicationId: ' '),
      preliminaryQuery(publicationId: 'not/a/path-segment'),
    ]) {
      expect(
        await load.execute(query),
        isA<ResultFailure<PublishedPreliminarySummary>>(),
      );
    }
    expect(catalog.queries, isEmpty);
  });

  test('passes the exact address and optional publication identity', () async {
    final catalog = DeferredPreliminaryCatalog();
    final query = preliminaryQuery(publicationId: 'synthetic-publication');
    final future = LoadPublishedPreliminarySummaryUseCase(
      catalog,
    ).execute(query);
    expect(catalog.queries.single, same(query));
    catalog.pending.single.complete(Result.success(preliminarySummary()));
    expect(await future, isA<ResultSuccess<PublishedPreliminarySummary>>());
  });
}
