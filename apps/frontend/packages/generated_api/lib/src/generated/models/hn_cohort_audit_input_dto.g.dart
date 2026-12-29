// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'hn_cohort_audit_input_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

HnCohortAuditInputDto _$HnCohortAuditInputDtoFromJson(
  Map<String, dynamic> json,
) => HnCohortAuditInputDto(
  candidates: (json['candidates'] as List<dynamic>)
      .map((e) => HnCohortCandidateDto.fromJson(e as Map<String, dynamic>))
      .toList(),
  endedAt: DateTime.parse(json['endedAt'] as String),
  expectedBindingConfigSha256: json['expectedBindingConfigSha256'] as String,
  interestId: json['interestId'] as String,
  scanPolicyId: json['scanPolicyId'] as String,
  sourceBindingId: json['sourceBindingId'] as String,
  startedAt: DateTime.parse(json['startedAt'] as String),
);

Map<String, dynamic> _$HnCohortAuditInputDtoToJson(
  HnCohortAuditInputDto instance,
) => <String, dynamic>{
  'candidates': instance.candidates,
  'endedAt': instance.endedAt.toIso8601String(),
  'expectedBindingConfigSha256': instance.expectedBindingConfigSha256,
  'interestId': instance.interestId,
  'scanPolicyId': instance.scanPolicyId,
  'sourceBindingId': instance.sourceBindingId,
  'startedAt': instance.startedAt.toIso8601String(),
};
