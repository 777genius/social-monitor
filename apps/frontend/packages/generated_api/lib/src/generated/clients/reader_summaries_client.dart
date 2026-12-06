// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:dio/dio.dart' hide Headers;
import 'package:retrofit/retrofit.dart';
import 'package:retrofit/error_logger.dart';

import '../models/cadence.dart';
import '../models/decide_reader_summary_topic_recommendation_request_dto.dart';
import '../models/decide_reader_summary_topic_recommendation_response_dto.dart';
import '../models/freshness_status.dart';
import '../models/hn_cohort_audit_dto.dart';
import '../models/hn_cohort_audit_input_dto.dart';
import '../models/list_reader_summaries_response_dto.dart';
import '../models/list_reader_summary_periods_response_dto.dart';
import '../models/list_reader_summary_topic_recommendations_response_dto.dart';
import '../models/order.dart';
import '../models/preliminary_publication_reconcile_response_dto.dart';
import '../models/preliminary_publication_request_dto.dart';
import '../models/preliminary_publication_response_dto.dart';
import '../models/preliminary_publication_withdrawal_response_dto.dart';
import '../models/preliminary_publication_write_response_dto.dart';
import '../models/preliminary_source_references_request_dto.dart';
import '../models/preliminary_source_references_response_dto.dart';
import '../models/preliminary_summary_preview_request_dto.dart';
import '../models/preliminary_summary_preview_response_dto.dart';
import '../models/reader_post_assessment_audit_dto.dart';
import '../models/reader_posts_page_dto.dart';
import '../models/reader_summary_job_status_response_dto.dart';
import '../models/reader_summary_quality_rejection_response_dto.dart';
import '../models/reader_summary_response_dto.dart';
import '../models/reader_summary_weekly_projection_response_dto.dart';
import '../models/request_reader_summary_request_dto.dart';
import '../models/request_reader_summary_response_dto.dart';
import '../models/scope_type.dart';

part 'reader_summaries_client.g.dart';

@RestApi()
abstract class ReaderSummariesClient {
  factory ReaderSummariesClient(Dio dio, {String? baseUrl}) =
      _ReaderSummariesClient;

  /// Read a published preliminary editorial edition for an exact local day.
  @GET('/preliminary-publication-days')
  Future<PreliminaryPublicationResponseDto>
  preliminaryPublicationDayControllerRead({
    @Query('timezone') required String timezone,
    @Query('localDay') required String localDay,
    @Query('interestId') required String interestId,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
  });

  /// Publish a reviewed preliminary edition, or report an unknown outcome.
  ///
  /// [body] - Name not received - field will be skipped.
  @POST('/preliminary-publication-requests')
  Future<PreliminaryPublicationWriteResponseDto>
  preliminaryPublicationWriteControllerCreate({
    @Header('idempotency-key') required String idempotencyKey,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Body() required PreliminaryPublicationRequestDto body,
  });

  /// Reconcile an uncertain preliminary publication without retrying it.
  ///
  /// [body] - Name not received - field will be skipped.
  @POST('/preliminary-publication-requests/reconcile')
  Future<PreliminaryPublicationReconcileResponseDto>
  preliminaryPublicationWriteControllerReconcile({
    @Header('idempotency-key') required String idempotencyKey,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Body() required PreliminaryPublicationRequestDto body,
  });

  /// Read a published preliminary editorial edition.
  @GET('/preliminary-publications/{publicationId}')
  Future<PreliminaryPublicationResponseDto>
  preliminaryPublicationControllerRead({
    @Path('publicationId') required String publicationId,
    @Query('interestId') required String interestId,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
  });

  /// Withdraw a preliminary edition and erase its content; repeating the request is safe.
  @POST('/preliminary-publications/{publicationId}/withdraw')
  Future<PreliminaryPublicationWithdrawalResponseDto>
  preliminaryPublicationWithdrawControllerWithdraw({
    @Path('publicationId') required String publicationId,
    @Query('interestId') required String interestId,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
  });

  /// Read current citation identities for review; does not preview or publish content.
  ///
  /// [body] - Name not received - field will be skipped.
  @POST('/preliminary-source-references')
  Future<PreliminarySourceReferencesResponseDto>
  preliminarySourceReferencesControllerRead({
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Body() required PreliminarySourceReferencesRequestDto body,
  });

  /// Preview a preliminary edition; does not publish it.
  ///
  /// [body] - Name not received - field will be skipped.
  @POST('/preliminary-summary-previews')
  Future<PreliminarySummaryPreviewResponseDto>
  preliminarySummaryPreviewControllerCreate({
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Body() required PreliminarySummaryPreviewRequestDto body,
  });

  /// Browse all collected posts in a period using saved assessments; no model calls.
  ///
  /// [authorization] - Optional Bearer API key. Requires read:feed. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - Workspace feed read access. Required when Authorization bearer API key is not supplied.
  @GET('/reader-posts')
  Future<ReaderPostsPageDto> readerPostsControllerList({
    @Query('endedAt') required String endedAt,
    @Query('startedAt') required String startedAt,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Query('cursor') String? cursor,
    @Query('excludedProviders') String? excludedProviders,
    @Query('limit') num? limit,
    @Query('order') Order? order,
    @Query('interestId') String? interestId,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// Audit saved current assessment outcomes for one selected-interest window; read-only, no model calls or repairs.
  @GET('/reader-posts/assessment-audit')
  Future<ReaderPostAssessmentAuditDto> readerPostsControllerAssessmentAudit({
    @Query('interestId') required String interestId,
    @Query('endedAt') required String endedAt,
    @Query('startedAt') required String startedAt,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
  });

  /// Read-only aggregate HN cohort observation; no upstream, eligibility or recovery authorization.
  ///
  /// Private body, at most 200 distinct HN IDs, half-open window [startedAt,endedAt) at most seven days. Requires fixed Content-Length and uncompressed application/json; raw and decoded UTF8 bounds are 64KiB.
  ///
  /// [contentLength] - Uncompressed JSON request bytes, 1..65536. Chunked and encoded requests are refused.
  ///
  /// [body] - Name not received - field will be skipped.
  @POST('/reader-posts/hn-cohort-audit')
  Future<HnCohortAuditDto> hnCohortAuditControllerRead({
    @Header('content-length') required String contentLength,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Body() required HnCohortAuditInputDto body,
  });

  /// List tenant/workspace summaries with cursor pagination.
  ///
  /// [preliminaryLocalDay] - Exact YYYY-MM-DD for minimal published preliminary addresses. Requires explicit timezone, workspace scope and durable user authorization; API keys and development roles are insufficient.
  ///
  /// [authorization] - Optional Bearer API key. Requires read:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - Comma-separated workspace roles. ReaderSummary reads allow owner, admin, member or viewer. Required when Authorization bearer API key is not supplied.
  @GET('/reader-summaries')
  Future<ListReaderSummariesResponseDto> readerSummaryControllerList({
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Query('preliminaryLocalDay') String? preliminaryLocalDay,
    @Query('cursor') String? cursor,
    @Query('limit') num? limit,
    @Query('memoryGuidanceApplied') bool? memoryGuidanceApplied,
    @Query('freshnessStatus') FreshnessStatus? freshnessStatus,
    @Query('subscriptionId') String? subscriptionId,
    @Query('userId') String? userId,
    @Query('providerKey') String? providerKey,
    @Query('timezone') String? timezone,
    @Query('periodEndedAt') String? periodEndedAt,
    @Query('periodStartedAt') String? periodStartedAt,
    @Query('cadence') Cadence? cadence,
    @Query('interestId') String? interestId,
    @Query('scopeType') ScopeType? scopeType,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// Get one tenant/workspace summary by id.
  ///
  /// [authorization] - Optional Bearer API key. Requires read:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - Comma-separated workspace roles. ReaderSummary reads allow owner, admin, member or viewer. Required when Authorization bearer API key is not supplied.
  @GET('/reader-summaries/{readerSummaryId}')
  Future<ReaderSummaryResponseDto> readerSummaryControllerGet({
    @Path('readerSummaryId') required String readerSummaryId,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// List lightweight reader summary periods for calendars.
  ///
  /// [authorization] - Optional Bearer API key. Requires read:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - Comma-separated workspace roles. ReaderSummary reads allow owner, admin, member or viewer. Required when Authorization bearer API key is not supplied.
  @GET('/reader-summaries/periods')
  Future<ListReaderSummaryPeriodsResponseDto>
  readerSummaryControllerListPeriods({
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Query('cursor') String? cursor,
    @Query('limit') num? limit,
    @Query('timezone') String? timezone,
    @Query('periodEndedAt') String? periodEndedAt,
    @Query('periodStartedBefore') String? periodStartedBefore,
    @Query('periodStartedFrom') String? periodStartedFrom,
    @Query('periodStartedAt') String? periodStartedAt,
    @Query('cadence') Cadence? cadence,
    @Query('interestId') String? interestId,
    @Query('scopeType') ScopeType? scopeType,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// Get the certified Monday-Sunday UTC reader summary projection.
  ///
  /// [authorization] - Optional Bearer API key. Requires read:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - Comma-separated workspace roles. ReaderSummary reads allow owner, admin, member or viewer. Required when Authorization bearer API key is not supplied.
  @GET('/reader-summaries/weekly')
  Future<ReaderSummaryWeeklyProjectionResponseDto>
  readerSummaryWeeklyProjectionControllerGet({
    @Query('weekStartedOn') required DateTime weekStartedOn,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// Get safe quality rejection diagnostics for a readerSummary job.
  ///
  /// [xWorkspaceRole] - Local-dev fallback only. ReaderSummary quality rejection diagnostics require owner or admin.
  ///
  /// [authorization] - Bearer OIDC JWT for production ReaderSummary quality rejection diagnostics.
  @GET('/reader-summary-jobs/{readerSummaryJobId}/quality-rejection')
  Future<ReaderSummaryQualityRejectionResponseDto>
  readerSummaryJobControllerGetQualityRejection({
    @Path('readerSummaryJobId') required String readerSummaryJobId,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Header('x-workspace-role') String? xWorkspaceRole,
    @Header('authorization') String? authorization,
  });

  /// Get readerSummary job status and safe timeline.
  ///
  /// [authorization] - Optional Bearer API key. Requires read:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - Comma-separated workspace roles. ReaderSummary job reads allow owner, admin, member or viewer. Required when Authorization bearer API key is not supplied.
  @GET('/reader-summary-jobs/{readerSummaryJobId}/status')
  Future<ReaderSummaryJobStatusResponseDto>
  readerSummaryJobControllerGetStatus({
    @Path('readerSummaryJobId') required String readerSummaryJobId,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// Request a readerSummary for a workspace or interest scope.
  ///
  /// [authorization] - Optional Bearer API key. Requires write:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - Comma-separated workspace roles. ReaderSummary requests require owner, admin or member. Required when Authorization bearer API key is not supplied.
  ///
  /// [body] - Name not received - field will be skipped.
  @POST('/reader-summary-requests')
  Future<RequestReaderSummaryResponseDto> readerSummaryRequestControllerCreate({
    @Header('idempotency-key') required String idempotencyKey,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Body() required RequestReaderSummaryRequestDto body,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// List topic promotion recommendations from recent summaries.
  ///
  /// [authorization] - Optional Bearer API key. Requires read:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - ReaderSummary recommendation reads allow owner, admin, member or viewer. Required when Authorization bearer API key is not supplied.
  @GET('/reader-summary-topic-recommendations')
  Future<ListReaderSummaryTopicRecommendationsResponseDto>
  readerSummaryTopicRecommendationControllerList({
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Query('limit') num? limit,
    @Query('windowDays') num? windowDays,
    @Query('interestId') String? interestId,
    @Query('scopeType') ScopeType? scopeType,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
  });

  /// Accept, reject or undo a topic promotion recommendation.
  ///
  /// [authorization] - Optional Bearer API key. Requires write:summaries. If supplied, x-workspace-role is not required.
  ///
  /// [xWorkspaceRole] - ReaderSummary topic recommendation decisions allow owner or admin. Required when Authorization bearer API key is not supplied.
  ///
  /// [body] - Name not received - field will be skipped.
  @POST('/reader-summary-topic-recommendations/{recommendationId}/decision')
  Future<DecideReaderSummaryTopicRecommendationResponseDto>
  readerSummaryTopicRecommendationControllerDecide({
    @Path('recommendationId') required String recommendationId,
    @Header('x-workspace-id') required String xWorkspaceId,
    @Header('x-tenant-id') required String xTenantId,
    @Body() required DecideReaderSummaryTopicRecommendationRequestDto body,
    @Header('authorization') String? authorization,
    @Header('x-workspace-role') String? xWorkspaceRole,
    @Header('x-user-id') String? xUserId,
  });
}
