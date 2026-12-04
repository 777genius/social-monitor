import 'dart:async';

import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/contracts/published_preliminary_summary_catalog.dart';
import 'package:social_monitor_summaries/src/application/queries/load_published_preliminary_summary_query.dart';
import 'package:social_monitor_summaries/src/domain/entities/preliminary_summary_content.dart';
import 'package:social_monitor_summaries/src/domain/entities/published_preliminary_summary.dart';
import 'package:social_monitor_summaries/src/domain/value_objects/preliminary_summary_address.dart';

import 'preliminary_summary_preview_fixture.dart';

LoadPublishedPreliminarySummaryQuery preliminaryQuery({
  String workspaceId = 'synthetic-workspace',
  String localDay = '2026-11-26',
  String? publicationId,
}) => LoadPublishedPreliminarySummaryQuery(
  address: PreliminarySummaryAddress(
    scope: WorkspaceScope(
      tenantId: 'synthetic-tenant',
      workspaceId: workspaceId,
    ),
    interestId: 'synthetic-interest',
    localDay: localDay,
    timezone: 'Europe/Kyiv',
  ),
  publicationId: publicationId,
);

Map<String, Object?> syntheticPublishedPreliminaryJson() =>
    syntheticPreliminaryPreviewJson()
      ..['kind'] = 'published_preliminary'
      ..['publicationId'] = 'synthetic-publication';

PublishedPreliminarySummary preliminarySummary({
  String title = 'Synthetic review',
  String localDay = '2026-11-26',
}) => PublishedPreliminarySummary(
  publicationId: 'synthetic-publication',
  digest: 'a' * 64,
  localDay: localDay,
  timezone: 'Europe/Kyiv',
  title: title,
  coverageDisclosure: 'Synthetic incomplete coverage.',
  claims: [
    PreliminarySummaryClaim(
      text: 'Synthetic reviewed claim.',
      links: [
        PreliminarySummaryLink(
          label: 'Source 1',
          uri: Uri.parse('https://example.test/source'),
        ),
      ],
    ),
  ],
);

final class DeferredPreliminaryCatalog
    implements PublishedPreliminarySummaryCatalog {
  final queries = <LoadPublishedPreliminarySummaryQuery>[];
  final pending = <Completer<Result<PublishedPreliminarySummary>>>[];

  @override
  Future<Result<PublishedPreliminarySummary>> read(
    LoadPublishedPreliminarySummaryQuery query,
  ) {
    queries.add(query);
    final completer = Completer<Result<PublishedPreliminarySummary>>();
    pending.add(completer);
    return completer.future;
  }
}
