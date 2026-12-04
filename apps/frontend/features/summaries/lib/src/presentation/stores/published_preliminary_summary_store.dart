import 'package:flutter/foundation.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../application/commands/open_reader_source_command.dart';
import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../application/use_cases/load_published_preliminary_summary_use_case.dart';
import '../../application/use_cases/open_reader_source_use_case.dart';
import '../../domain/entities/published_preliminary_summary.dart';

/// One addressed read; refresh always revalidates without retaining old text.
final class PublishedPreliminarySummaryStore extends ChangeNotifier {
  PublishedPreliminarySummaryStore({
    required LoadPublishedPreliminarySummaryUseCase load,
    required OpenReaderSourceUseCase openReaderSource,
  }) : _load = load,
       _openReaderSource = openReaderSource;

  final LoadPublishedPreliminarySummaryUseCase _load;
  final OpenReaderSourceUseCase _openReaderSource;
  final OperationGenerationGuard _generation = OperationGenerationGuard();
  LoadPublishedPreliminarySummaryQuery? _query;
  bool _disposed = false;
  AsyncViewState<PublishedPreliminarySummary> _state = const InitialViewState();
  AsyncViewState<PublishedPreliminarySummary> get state => _state;

  Future<void> load(LoadPublishedPreliminarySummaryQuery query) async {
    if (_disposed) return;
    _query = query;
    final generation = _generation.markOperationStarted();
    _state = const LoadingViewState();
    notifyListeners();
    final result = await _load.execute(query);
    if (_disposed || !_generation.isCurrent(generation)) return;
    _state = result.fold(
      onSuccess: (summary) => ReadyViewState(summary),
      onFailure: (failure) => switch (failure) {
        NotFoundFailure() => const EmptyViewState(
          reason:
              'No published preliminary summary is available for this address.',
        ),
        UnauthorizedFailure() ||
        ForbiddenFailure() => PermissionRequiredViewState(
          permissionKey: 'reader-summaries.read',
          message: failure.message,
        ),
        _ => FailureViewState(failure: failure),
      },
    );
    notifyListeners();
  }

  Future<void> refresh() async {
    final query = _query;
    if (query != null) await load(query);
  }

  Future<void> openSource(Uri uri) async {
    final state = _state;
    if (_disposed || state is! ReadyViewState<PublishedPreliminarySummary>) {
      return;
    }
    final summary = state.value;
    if (!summary.claims.any(
      (claim) => claim.links.any((link) => link.uri == uri),
    )) {
      return;
    }
    await _openReaderSource(
      OpenReaderSourceCommand(
        summaryId: summary.publicationId,
        kind: 'read_source',
        label: 'Open source',
        canonicalUrl: uri.toString(),
        idempotencyKey: '${summary.publicationId}:source:${uri.hashCode}',
      ),
    );
  }

  @override
  void dispose() {
    _disposed = true;
    _generation.invalidate();
    _query = null;
    _state = const InitialViewState();
    super.dispose();
  }
}
