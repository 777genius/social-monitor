import 'package:social_monitor_generated_api/social_monitor_generated_api.dart'
    as generated;
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import '../../application/contracts/preliminary_summary_day_catalog.dart';
import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../domain/entities/preliminary_summary_day_edition.dart';
import '../../domain/value_objects/preliminary_summary_address.dart';
import 'generated_published_preliminary_summary_catalog.dart';

/// Bounded discovery through existing authorized endpoints, followed by exact
/// day reads. It never treats a preview, a 403 or a failed read as a publication.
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
    final interests = await _runtime.client
        .send<generated.ListInterestsResponseDto>(
          generated.WorkspaceRequest(scope: scope),
          () => _runtime.rest.interests.interestControllerList(
            xTenantId: scope.tenantId,
            xWorkspaceId: scope.workspaceId,
            limit: 21,
          ),
        );
    return interests.fold<Future<Result<List<PreliminarySummaryDayEdition>>>>(
      onFailure: (failure) async => Result.failure(failure),
      onSuccess: (page) async {
        if (page.nextCursor != null ||
            page.interests.length > 20 ||
            page.interests.any(
              (interest) =>
                  interest.tenantId != scope.tenantId ||
                  interest.workspaceId != scope.workspaceId,
            )) {
          return const Result.failure(
            ValidationFailure(
              message:
                  'Select a workspace with at most 20 interests to browse preliminary editions.',
              code: 'summaries.preliminary_discovery_limit',
            ),
          );
        }
        final editions = <PreliminarySummaryDayEdition>[];
        final seen = <String>{};
        for (final interest in page.interests) {
          if (interest.status !=
              generated.InterestResponseDtoStatusStatus.active) {
            continue;
          }
          for (final timezone in timezones) {
            final read = await _publications.read(
              LoadPublishedPreliminarySummaryQuery(
                address: PreliminarySummaryAddress(
                  scope: scope,
                  interestId: interest.id,
                  localDay: localDay,
                  timezone: timezone,
                ),
              ),
            );
            final failure = read.fold<AppFailure?>(
              onSuccess: (_) => null,
              onFailure: (failure) => failure,
            );
            if (failure is NotFoundFailure) continue;
            if (failure != null) return Result.failure(failure);
            read.fold(
              onFailure: (_) {},
              onSuccess: (summary) {
                if (seen.add(summary.publicationId)) {
                  editions.add(
                    PreliminarySummaryDayEdition(
                      interestName: interest.name,
                      summary: summary,
                    ),
                  );
                }
              },
            );
          }
        }
        return Result.success(List.unmodifiable(editions));
      },
    );
  }
}
