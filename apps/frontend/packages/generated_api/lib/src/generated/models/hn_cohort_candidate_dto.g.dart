// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'hn_cohort_candidate_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

HnCohortCandidateDto _$HnCohortCandidateDtoFromJson(
  Map<String, dynamic> json,
) => HnCohortCandidateDto(
  externalId: json['externalId'] as String,
  observedExternalUrl: json['observedExternalUrl'] as String?,
  publishedAt: DateTime.parse(json['publishedAt'] as String),
);

Map<String, dynamic> _$HnCohortCandidateDtoToJson(
  HnCohortCandidateDto instance,
) => <String, dynamic>{
  'externalId': instance.externalId,
  'observedExternalUrl': instance.observedExternalUrl,
  'publishedAt': instance.publishedAt.toIso8601String(),
};
