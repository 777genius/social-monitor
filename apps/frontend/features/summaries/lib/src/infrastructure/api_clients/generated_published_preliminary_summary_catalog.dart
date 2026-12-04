import 'package:social_monitor_generated_api/social_monitor_generated_api.dart'
    as generated;
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../application/contracts/published_preliminary_summary_catalog.dart';
import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../domain/entities/published_preliminary_summary.dart';
import '../mappers/published_preliminary_summary_mapper.dart';

final class GeneratedPublishedPreliminarySummaryCatalog
    implements PublishedPreliminarySummaryCatalog {
  GeneratedPublishedPreliminarySummaryCatalog({required Object runtime})
    : _runtime = runtime as generated.GeneratedApiRuntime;

  final generated.GeneratedApiRuntime _runtime;

  @override
  Future<Result<PublishedPreliminarySummary>> read(
    LoadPublishedPreliminarySummaryQuery query,
  ) async {
    final address = query.address;
    final id = query.publicationId;
    final response = await _runtime.client
        .send<generated.PreliminaryPublicationResponseDto>(
          generated.WorkspaceRequest(scope: address.scope),
          () => id == null
              ? _runtime.rest.readerSummaries
                    .preliminaryPublicationDayControllerRead(
                      xTenantId: address.scope.tenantId,
                      xWorkspaceId: address.scope.workspaceId,
                      interestId: address.interestId,
                      localDay: address.localDay,
                      timezone: address.timezone,
                    )
              : _runtime.rest.readerSummaries
                    .preliminaryPublicationControllerRead(
                      xTenantId: address.scope.tenantId,
                      xWorkspaceId: address.scope.workspaceId,
                      interestId: address.interestId,
                      publicationId: id,
                    ),
        );
    return response.fold(
      onSuccess: (dto) {
        final summary = const PublishedPreliminarySummaryMapper().map(
          dto,
          query: query,
        );
        return summary == null
            ? const Result.failure(
                ValidationFailure(
                  message:
                      'The preliminary summary response could not be verified.',
                  code: 'summaries.preliminary_response_invalid',
                ),
              )
            : Result.success(summary);
      },
      onFailure: Result<PublishedPreliminarySummary>.failure,
    );
  }
}
