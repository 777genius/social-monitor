// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'hn_cohort_audit_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

HnCohortAuditDto _$HnCohortAuditDtoFromJson(Map<String, dynamic> json) =>
    HnCohortAuditDto(
      binding: HnCohortBindingObservationDto.fromJson(
        json['binding'] as Map<String, dynamic>,
      ),
      candidateCount: json['candidateCount'] as num,
      coverage: HnCohortCoverageDto.fromJson(
        json['coverage'] as Map<String, dynamic>,
      ),
      endedAt: DateTime.parse(json['endedAt'] as String),
      interestId: json['interestId'] as String,
      observedAt: DateTime.parse(json['observedAt'] as String),
      overlaps: Map<String, int>.from(json['overlaps'] as Map),
      partition: Map<String, int>.from(json['partition'] as Map),
      scanPolicyId: json['scanPolicyId'] as String,
      sourceBindingId: json['sourceBindingId'] as String,
      startedAt: DateTime.parse(json['startedAt'] as String),
    );

Map<String, dynamic> _$HnCohortAuditDtoToJson(HnCohortAuditDto instance) =>
    <String, dynamic>{
      'binding': instance.binding,
      'candidateCount': instance.candidateCount,
      'coverage': instance.coverage,
      'endedAt': instance.endedAt.toIso8601String(),
      'interestId': instance.interestId,
      'observedAt': instance.observedAt.toIso8601String(),
      'overlaps': instance.overlaps,
      'partition': instance.partition,
      'scanPolicyId': instance.scanPolicyId,
      'sourceBindingId': instance.sourceBindingId,
      'startedAt': instance.startedAt.toIso8601String(),
    };
