// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'reader_post_assessment_audit_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

ReaderPostAssessmentAuditDto _$ReaderPostAssessmentAuditDtoFromJson(
  Map<String, dynamic> json,
) => ReaderPostAssessmentAuditDto(
  configuration: ReaderPostAssessmentAuditConfigurationDto.fromJson(
    json['configuration'] as Map<String, dynamic>,
  ),
  endedAt: json['endedAt'] as String,
  interestId: json['interestId'] as String,
  observedAt: json['observedAt'] as String,
  providers: (json['providers'] as List<dynamic>)
      .map(
        (e) => ReaderPostAssessmentAuditProviderDto.fromJson(
          e as Map<String, dynamic>,
        ),
      )
      .toList(),
  startedAt: json['startedAt'] as String,
  total: ReaderPostAssessmentAuditCountsDto.fromJson(
    json['total'] as Map<String, dynamic>,
  ),
);

Map<String, dynamic> _$ReaderPostAssessmentAuditDtoToJson(
  ReaderPostAssessmentAuditDto instance,
) => <String, dynamic>{
  'configuration': instance.configuration,
  'endedAt': instance.endedAt,
  'interestId': instance.interestId,
  'observedAt': instance.observedAt,
  'providers': instance.providers,
  'startedAt': instance.startedAt,
  'total': instance.total,
};
