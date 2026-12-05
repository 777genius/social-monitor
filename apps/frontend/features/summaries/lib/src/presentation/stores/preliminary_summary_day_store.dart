import 'package:flutter/foundation.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import '../../application/commands/open_reader_source_command.dart';
import '../../application/use_cases/load_preliminary_summary_day_use_case.dart';
import '../../application/use_cases/open_reader_source_use_case.dart';
import '../../domain/entities/preliminary_summary_day_edition.dart';

final class PreliminarySummaryDayStore extends ChangeNotifier {
  PreliminarySummaryDayStore({
    required LoadPreliminarySummaryDayUseCase load,
    required OpenReaderSourceUseCase openReaderSource,
    required this.scope,
    required List<String> timezones,
  }) : _load = load,
       _openReaderSource = openReaderSource,
       timezones = List.unmodifiable(timezones);
  final LoadPreliminarySummaryDayUseCase _load;
  final OpenReaderSourceUseCase _openReaderSource;
  final WorkspaceScope scope;
  final List<String> timezones;
  final OperationGenerationGuard _generation = OperationGenerationGuard();
  bool _disposed = false;
  String? _localDay;
  AsyncViewState<List<PreliminarySummaryDayEdition>> _state =
      const InitialViewState();
  AsyncViewState<List<PreliminarySummaryDayEdition>> get state => _state;

  Future<void> load(String localDay) async {
    if (_disposed) return;
    _localDay = localDay;
    final generation = _generation.markOperationStarted();
    _state = const LoadingViewState();
    notifyListeners();
    final result = await _load.execute(
      scope: scope,
      localDay: localDay,
      timezones: timezones,
    );
    if (_disposed || !_generation.isCurrent(generation)) return;
    _state = result.fold(
      onSuccess: (editions) => editions.isEmpty
          ? const EmptyViewState(
              reason: 'No preliminary editions for this day.',
            )
          : ReadyViewState(editions),
      onFailure: (failure) => switch (failure) {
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
    final day = _localDay;
    if (day != null) await load(day);
  }

  Future<void> openSource(String publicationId, Uri uri) async {
    final state = _state;
    if (_disposed ||
        state is! ReadyViewState<List<PreliminarySummaryDayEdition>>) {
      return;
    }
    if (!state.value.any(
      (edition) =>
          edition.summary.publicationId == publicationId &&
          edition.summary.claims.any(
            (claim) => claim.links.any((link) => link.uri == uri),
          ),
    )) {
      return;
    }
    await _openReaderSource(
      OpenReaderSourceCommand(
        summaryId: publicationId,
        kind: 'read_source',
        label: 'Open source',
        canonicalUrl: uri.toString(),
        idempotencyKey: '$publicationId:source:${uri.hashCode}',
      ),
    );
  }

  void clear() {
    if (_disposed) return;
    _generation.invalidate();
    _localDay = null;
    _state = const InitialViewState();
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation.invalidate();
    _localDay = null;
    _state = const InitialViewState();
    super.dispose();
  }
}
