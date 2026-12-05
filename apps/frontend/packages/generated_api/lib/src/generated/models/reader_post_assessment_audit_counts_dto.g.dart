// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'reader_post_assessment_audit_counts_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

ReaderPostAssessmentAuditCountsDto _$ReaderPostAssessmentAuditCountsDtoFromJson(
  Map<String, dynamic> json,
) => ReaderPostAssessmentAuditCountsDto(
  backlogCount: json['backlogCount'] as num,
  denominator: json['denominator'] as num,
  oldestBacklogAgeMs: json['oldestBacklogAgeMs'] as num?,
  reasons: Map<String, int>.from(json['reasons'] as Map),
);

Map<String, dynamic> _$ReaderPostAssessmentAuditCountsDtoToJson(
  ReaderPostAssessmentAuditCountsDto instance,
) => <String, dynamic>{
  'backlogCount': instance.backlogCount,
  'denominator': instance.denominator,
  'oldestBacklogAgeMs': instance.oldestBacklogAgeMs,
  'reasons': instance.reasons,
};
