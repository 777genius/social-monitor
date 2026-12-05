import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import '../../domain/entities/preliminary_summary_day_edition.dart';

abstract interface class PreliminarySummaryDayCatalog {
  /// Revalidates current access and each edition. No cached publication text.
  Future<Result<List<PreliminarySummaryDayEdition>>> readDay({
    required WorkspaceScope scope,
    required String localDay,
    required List<String> timezones,
  });
}
