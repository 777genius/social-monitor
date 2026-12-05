// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'reader_post_assessment_audit_provider_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

ReaderPostAssessmentAuditProviderDto
_$ReaderPostAssessmentAuditProviderDtoFromJson(Map<String, dynamic> json) =>
    ReaderPostAssessmentAuditProviderDto(
      backlogCount: json['backlogCount'] as num,
      denominator: json['denominator'] as num,
      oldestBacklogAgeMs: json['oldestBacklogAgeMs'] as num?,
      providerKey: json['providerKey'] as String,
      reasons: Map<String, int>.from(json['reasons'] as Map),
    );

Map<String, dynamic> _$ReaderPostAssessmentAuditProviderDtoToJson(
  ReaderPostAssessmentAuditProviderDto instance,
) => <String, dynamic>{
  'backlogCount': instance.backlogCount,
  'denominator': instance.denominator,
  'oldestBacklogAgeMs': instance.oldestBacklogAgeMs,
  'providerKey': instance.providerKey,
  'reasons': instance.reasons,
};
