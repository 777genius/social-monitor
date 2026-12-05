// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'reader_post_assessment_audit_configuration_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

ReaderPostAssessmentAuditConfigurationDto
_$ReaderPostAssessmentAuditConfigurationDtoFromJson(
  Map<String, dynamic> json,
) => ReaderPostAssessmentAuditConfigurationDto(
  inputBuilderVersion: json['inputBuilderVersion'] as String,
  modelConfigVersion: json['modelConfigVersion'] as String,
  provider: json['provider'] as String,
  requestedModel: json['requestedModel'] as String,
  resultSchemaVersion: json['resultSchemaVersion'] as String,
  rubricSha256: json['rubricSha256'] as String,
  rubricVersion: json['rubricVersion'] as String,
);

Map<String, dynamic> _$ReaderPostAssessmentAuditConfigurationDtoToJson(
  ReaderPostAssessmentAuditConfigurationDto instance,
) => <String, dynamic>{
  'inputBuilderVersion': instance.inputBuilderVersion,
  'modelConfigVersion': instance.modelConfigVersion,
  'provider': instance.provider,
  'requestedModel': instance.requestedModel,
  'resultSchemaVersion': instance.resultSchemaVersion,
  'rubricSha256': instance.rubricSha256,
  'rubricVersion': instance.rubricVersion,
};
