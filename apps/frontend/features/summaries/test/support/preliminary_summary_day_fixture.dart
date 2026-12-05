import 'dart:async';

import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/contracts/preliminary_summary_day_catalog.dart';
import 'package:social_monitor_summaries/src/domain/entities/preliminary_summary_day_edition.dart';

import 'published_preliminary_summary_fixture.dart';

List<PreliminarySummaryDayEdition> preliminaryDayEditions({
  required String title,
  required String localDay,
}) => [
  PreliminarySummaryDayEdition(
    interestId: 'synthetic-interest',
    summary: preliminarySummary(title: title, localDay: localDay),
  ),
];

final class DeferredPreliminaryDayCatalog
    implements PreliminarySummaryDayCatalog {
  final pending = <Completer<Result<List<PreliminarySummaryDayEdition>>>>[];

  @override
  Future<Result<List<PreliminarySummaryDayEdition>>> readDay({
    required WorkspaceScope scope,
    required String localDay,
    required List<String> timezones,
  }) {
    final completer = Completer<Result<List<PreliminarySummaryDayEdition>>>();
    pending.add(completer);
    return completer.future;
  }
}
