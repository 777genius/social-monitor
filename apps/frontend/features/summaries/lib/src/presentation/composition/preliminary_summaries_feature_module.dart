import 'dart:async';

import 'package:modularity_flutter/modularity_flutter.dart';

import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../application/use_cases/load_published_preliminary_summary_use_case.dart';
import '../../application/use_cases/open_reader_source_use_case.dart';
import '../../infrastructure/api_clients/generated_published_preliminary_summary_catalog.dart';
import '../../infrastructure/data_sources/callback_reader_source_launcher.dart';
import '../../infrastructure/data_sources/url_launcher_reader_source_launcher.dart';
import '../stores/published_preliminary_summary_store.dart';

final class PreliminarySummariesFeatureModule extends Module {
  PreliminarySummariesFeatureModule({
    required this.generatedApiRuntime,
    required this.query,
    this.onOpenReaderSource,
  });

  final Object generatedApiRuntime;
  final LoadPublishedPreliminarySummaryQuery query;
  final FutureOr<void> Function(Uri uri)? onOpenReaderSource;

  Object get retentionKey =>
      ('preliminary-summary', generatedApiRuntime, query);

  @override
  void binds(Binder i) {}

  PublishedPreliminarySummaryStore createStore() =>
      PublishedPreliminarySummaryStore(
        load: LoadPublishedPreliminarySummaryUseCase(
          GeneratedPublishedPreliminarySummaryCatalog(
            runtime: generatedApiRuntime,
          ),
        ),
        openReaderSource: OpenReaderSourceUseCase(switch (onOpenReaderSource) {
          final callback? => CallbackReaderSourceLauncher(callback),
          null => const UrlLauncherReaderSourceLauncher(),
        }),
      );
}
