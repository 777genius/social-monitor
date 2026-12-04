import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../domain/entities/published_preliminary_summary.dart';
import '../queries/load_published_preliminary_summary_query.dart';

abstract interface class PublishedPreliminarySummaryCatalog {
  Future<Result<PublishedPreliminarySummary>> read(
    LoadPublishedPreliminarySummaryQuery query,
  );
}
