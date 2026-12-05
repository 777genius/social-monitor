import 'package:social_monitor_generated_api/social_monitor_generated_api.dart'
    as generated;
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../application/contracts/preliminary_summary_day_catalog.dart';
import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../domain/entities/preliminary_summary_day_edition.dart';
import '../../domain/value_objects/preliminary_summary_address.dart';
import 'generated_published_preliminary_summary_catalog.dart';

/// Discovers publication addresses through the public reader response, then
/// revalidates each immutable edition through its normal addressed read.
final class GeneratedPreliminarySummaryDayCatalog
    implements PreliminarySummaryDayCatalog {
  GeneratedPreliminarySummaryDayCatalog({required Object runtime})
    : _runtime = runtime as generated.GeneratedApiRuntime,
      _publications = GeneratedPublishedPreliminarySummaryCatalog(
        runtime: runtime,
      );
  final generated.GeneratedApiRuntime _runtime;
  final GeneratedPublishedPreliminarySummaryCatalog _publications;

  @override
  Future<Result<List<PreliminarySummaryDayEdition>>> readDay({
    required WorkspaceScope scope,
    required String localDay,
    required List<String> timezones,
  }) async {
    final editions = <PreliminarySummaryDayEdition>[];
    final seen = <String>{};
    for (final timezone in timezones) {
      final discovery = await _runtime.client
          .send<generated.ListReaderSummariesResponseDto>(
            generated.WorkspaceRequest(scope: scope),
            () => _runtime.rest.readerSummaries.readerSummaryControllerList(
              xTenantId: scope.tenantId,
              xWorkspaceId: scope.workspaceId,
              scopeType: generated.ScopeType.workspace,
              limit: 1,
              preliminaryLocalDay: localDay,
              timezone: timezone,
            ),
          );
      final failure = discovery.fold<AppFailure?>(
        onSuccess: (_) => null,
        onFailure: (failure) => failure,
      );
      if (failure != null) {
        return Result.failure(failure);
      }
      final page = discovery.fold(
        onSuccess: (page) => page,
        onFailure: (_) => throw StateError('Unreachable discovery failure'),
      );
      final addresses = page.preliminaryPublications;
      if (addresses == null || addresses.length > 20) {
        return const Result.failure(
          ValidationFailure(
            message: 'Publication discovery is unavailable.',
            code: 'summaries.preliminary_discovery_invalid',
          ),
        );
      }
      for (final address in addresses) {
        final query = LoadPublishedPreliminarySummaryQuery(
          publicationId: address.publicationId,
          address: PreliminarySummaryAddress(
            scope: scope,
            interestId: address.interestId,
            localDay: localDay,
            timezone: timezone,
          ),
        );
        if (!query.isValid ||
            address.localDay != localDay ||
            address.timezone != timezone ||
            !RegExp(r'^[a-f0-9]{64}$').hasMatch(address.digest) ||
            !seen.add(address.publicationId)) {
          return const Result.failure(
            ValidationFailure(
              message: 'The publication address could not be verified.',
              code: 'summaries.preliminary_discovery_invalid',
            ),
          );
        }
        final read = await _publications.read(query);
        final readFailure = read.fold<AppFailure?>(
          onSuccess: (_) => null,
          onFailure: (failure) => failure,
        );
        // A publication can be withdrawn between discovery and the addressed read.
        if (readFailure is NotFoundFailure) {
          continue;
        }
        if (readFailure != null) {
          return Result.failure(readFailure);
        }
        final summary = read.fold(
          onSuccess: (summary) => summary,
          onFailure: (_) => throw StateError('Unreachable publication failure'),
        );
        if (summary.digest != address.digest) {
          return const Result.failure(
            ValidationFailure(
              message: 'The publication changed during discovery.',
              code: 'summaries.preliminary_discovery_invalid',
            ),
          );
        }
        editions.add(
          PreliminarySummaryDayEdition(
            interestId: address.interestId,
            summary: summary,
          ),
        );
      }
    }
    return Result.success(List.unmodifiable(editions));
  }
}
