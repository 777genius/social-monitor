import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../domain/entities/published_preliminary_summary.dart';
import '../contracts/published_preliminary_summary_catalog.dart';
import '../queries/load_published_preliminary_summary_query.dart';

final class LoadPublishedPreliminarySummaryUseCase {
  const LoadPublishedPreliminarySummaryUseCase(this._catalog);
  final PublishedPreliminarySummaryCatalog _catalog;

  Future<Result<PublishedPreliminarySummary>> execute(
    LoadPublishedPreliminarySummaryQuery query,
  ) async {
    if (!query.isValid) {
      return const Result.failure(
        ValidationFailure(
          message:
              'A workspace, interest, local day and timezone are required.',
          code: 'summaries.preliminary_address_invalid',
        ),
      );
    }
    return _catalog.read(query);
  }
}
