import 'package:flutter/material.dart';
import 'package:marionette_flutter/marionette_flutter.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/contracts/published_preliminary_summary_catalog.dart';
import 'package:social_monitor_summaries/src/application/queries/load_published_preliminary_summary_query.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_published_preliminary_summary_use_case.dart';
import 'package:social_monitor_summaries/src/application/use_cases/open_reader_source_use_case.dart';
import 'package:social_monitor_summaries/src/domain/entities/published_preliminary_summary.dart';
import 'package:social_monitor_summaries/src/infrastructure/data_sources/callback_reader_source_launcher.dart';
import 'package:social_monitor_summaries/src/presentation/pages/published_preliminary_summary_page.dart';
import 'package:social_monitor_summaries/src/presentation/stores/published_preliminary_summary_store.dart';

import '../test/support/published_preliminary_summary_fixture.dart';

/// Synthetic page/store qualification only. No API, model or source is called.
/// This entrypoint is never used by production routing or release builds.
void main() {
  final logs = PrintLogCollector();
  MarionetteBinding.ensureInitialized(
    MarionetteConfiguration(
      logCollector: logs,
      isInteractiveWidget: (type) => type == AppButton || type == TextButton,
      extractText: (element) => switch (element.widget) {
        AppButton(:final label) => label,
        TextButton(child: Text(:final data)) => data,
        _ => null,
      },
    ),
  );
  FlutterError.onError = (details) {
    logs.addLog('Synthetic Flutter error: ${details.exceptionAsString()}');
    FlutterError.presentError(details);
  };
  logs.addLog('Synthetic preliminary page qualification; no connected API.');
  runApp(_QualificationApp(logs: logs));
}

final class _QualificationApp extends StatefulWidget {
  const _QualificationApp({required this.logs});
  final PrintLogCollector logs;

  @override
  State<_QualificationApp> createState() => _QualificationAppState();
}

final class _QualificationAppState extends State<_QualificationApp> {
  late final PublishedPreliminarySummaryStore store;

  @override
  void initState() {
    super.initState();
    store = PublishedPreliminarySummaryStore(
      load: LoadPublishedPreliminarySummaryUseCase(_Catalog(widget.logs)),
      openReaderSource: OpenReaderSourceUseCase(
        CallbackReaderSourceLauncher(
          (uri) => widget.logs.addLog('Synthetic source callback: $uri'),
        ),
      ),
    );
  }

  @override
  void dispose() {
    store.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = AppTheme.light();
    return AppHeadlessScope(
      theme: theme,
      appBuilder: (overlayBuilder) => MaterialApp(
        theme: theme,
        builder: overlayBuilder,
        home: Scaffold(
          appBar: AppBar(title: const Text('Synthetic preliminary UI')),
          body: PublishedPreliminarySummaryPage(
            store: store,
            query: preliminaryQuery(),
          ),
        ),
      ),
    );
  }
}

final class _Catalog implements PublishedPreliminarySummaryCatalog {
  _Catalog(this.logs);
  final PrintLogCollector logs;
  int reads = 0;

  @override
  Future<Result<PublishedPreliminarySummary>> read(
    LoadPublishedPreliminarySummaryQuery query,
  ) async {
    reads += 1;
    final state = switch (reads) {
      2 => 'forbidden',
      3 => 'missing',
      _ => 'published',
    };
    logs.addLog('Synthetic read $reads: $state');
    return switch (reads) {
      2 => const Result.failure(
        ForbiddenFailure(message: 'Synthetic access revoked'),
      ),
      3 => const Result.failure(
        NotFoundFailure(message: 'Synthetic withdrawn publication'),
      ),
      _ => Result.success(preliminarySummary()),
    };
  }
}
