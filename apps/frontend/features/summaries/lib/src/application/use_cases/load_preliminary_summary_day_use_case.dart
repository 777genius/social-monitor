import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../domain/entities/preliminary_summary_day_edition.dart';
import '../contracts/preliminary_summary_day_catalog.dart';

final class LoadPreliminarySummaryDayUseCase {
  const LoadPreliminarySummaryDayUseCase(this._catalog);
  final PreliminarySummaryDayCatalog _catalog;

  Future<Result<List<PreliminarySummaryDayEdition>>> execute({
    required WorkspaceScope scope,
    required String localDay,
    required List<String> timezones,
  }) async {
    if (!scope.isValid ||
        !RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(localDay) ||
        DateTime.tryParse(
              '${localDay}T00:00:00Z',
            )?.toIso8601String().substring(0, 10) !=
            localDay ||
        timezones.isEmpty ||
        timezones.length > 4 ||
        timezones.toSet().length != timezones.length ||
        timezones.any(
          (zone) => zone.isEmpty || zone.trim() != zone || zone.length > 100,
        )) {
      return const Result.failure(
        ValidationFailure(
          message: 'Invalid preliminary summary day.',
          code: 'summaries.preliminary_day_invalid',
        ),
      );
    }
    return _catalog.readDay(
      scope: scope,
      localDay: localDay,
      timezones: List.unmodifiable(timezones),
    );
  }
}
