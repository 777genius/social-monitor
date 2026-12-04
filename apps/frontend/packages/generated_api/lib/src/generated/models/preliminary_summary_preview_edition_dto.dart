// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_summary_claim_dto.dart';
import 'preliminary_summary_preview_edition_dto_assessment_assessment.dart';
import 'preliminary_summary_preview_edition_dto_coverage_coverage.dart';
import 'preliminary_summary_preview_edition_dto_provenance_provenance.dart';
import 'preliminary_summary_preview_edition_dto_schema_version_schema_version.dart';

part 'preliminary_summary_preview_edition_dto.g.dart';

@JsonSerializable()
class PreliminarySummaryPreviewEditionDto {
  const PreliminarySummaryPreviewEditionDto({
    required this.assessment,
    required this.claims,
    required this.coverage,
    required this.coverageDisclosure,
    required this.interestId,
    required this.localDay,
    required this.periodEndedAt,
    required this.periodStartedAt,
    required this.provenance,
    required this.reviewedAt,
    required this.reviewerId,
    required this.schemaVersion,
    required this.tenantId,
    required this.timezone,
    required this.title,
    required this.workspaceId,
  });

  factory PreliminarySummaryPreviewEditionDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminarySummaryPreviewEditionDtoFromJson(json);

  final PreliminarySummaryPreviewEditionDtoAssessmentAssessment assessment;
  final List<PreliminarySummaryClaimDto> claims;
  final PreliminarySummaryPreviewEditionDtoCoverageCoverage coverage;
  final String coverageDisclosure;
  final String interestId;
  final String localDay;
  final String periodEndedAt;
  final String periodStartedAt;
  final PreliminarySummaryPreviewEditionDtoProvenanceProvenance provenance;
  final String reviewedAt;
  final String reviewerId;
  final PreliminarySummaryPreviewEditionDtoSchemaVersionSchemaVersion
  schemaVersion;
  final String tenantId;
  final String timezone;
  final String title;
  final String workspaceId;

  Map<String, Object?> toJson() =>
      _$PreliminarySummaryPreviewEditionDtoToJson(this);
}
