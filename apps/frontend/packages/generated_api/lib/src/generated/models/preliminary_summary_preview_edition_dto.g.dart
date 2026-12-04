// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_summary_preview_edition_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminarySummaryPreviewEditionDto
_$PreliminarySummaryPreviewEditionDtoFromJson(
  Map<String, dynamic> json,
) => PreliminarySummaryPreviewEditionDto(
  assessment: PreliminarySummaryPreviewEditionDtoAssessmentAssessment.fromJson(
    json['assessment'] as String,
  ),
  claims: (json['claims'] as List<dynamic>)
      .map(
        (e) => PreliminarySummaryClaimDto.fromJson(e as Map<String, dynamic>),
      )
      .toList(),
  coverage: PreliminarySummaryPreviewEditionDtoCoverageCoverage.fromJson(
    json['coverage'] as String,
  ),
  coverageDisclosure: json['coverageDisclosure'] as String,
  interestId: json['interestId'] as String,
  localDay: json['localDay'] as String,
  periodEndedAt: json['periodEndedAt'] as String,
  periodStartedAt: json['periodStartedAt'] as String,
  provenance: PreliminarySummaryPreviewEditionDtoProvenanceProvenance.fromJson(
    json['provenance'] as String,
  ),
  reviewedAt: json['reviewedAt'] as String,
  reviewerId: json['reviewerId'] as String,
  schemaVersion:
      PreliminarySummaryPreviewEditionDtoSchemaVersionSchemaVersion.fromJson(
        json['schemaVersion'] as String,
      ),
  tenantId: json['tenantId'] as String,
  timezone: json['timezone'] as String,
  title: json['title'] as String,
  workspaceId: json['workspaceId'] as String,
);

Map<String, dynamic> _$PreliminarySummaryPreviewEditionDtoToJson(
  PreliminarySummaryPreviewEditionDto instance,
) => <String, dynamic>{
  'assessment': instance.assessment,
  'claims': instance.claims,
  'coverage': instance.coverage,
  'coverageDisclosure': instance.coverageDisclosure,
  'interestId': instance.interestId,
  'localDay': instance.localDay,
  'periodEndedAt': instance.periodEndedAt,
  'periodStartedAt': instance.periodStartedAt,
  'provenance': instance.provenance,
  'reviewedAt': instance.reviewedAt,
  'reviewerId': instance.reviewerId,
  'schemaVersion': instance.schemaVersion,
  'tenantId': instance.tenantId,
  'timezone': instance.timezone,
  'title': instance.title,
  'workspaceId': instance.workspaceId,
};
