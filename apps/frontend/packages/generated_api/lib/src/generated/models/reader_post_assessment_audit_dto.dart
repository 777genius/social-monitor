// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'reader_post_assessment_audit_configuration_dto.dart';
import 'reader_post_assessment_audit_counts_dto.dart';
import 'reader_post_assessment_audit_provider_dto.dart';

part 'reader_post_assessment_audit_dto.g.dart';

@JsonSerializable()
class ReaderPostAssessmentAuditDto {
  const ReaderPostAssessmentAuditDto({
    required this.configuration,
    required this.endedAt,
    required this.interestId,
    required this.observedAt,
    required this.providers,
    required this.startedAt,
    required this.total,
  });

  factory ReaderPostAssessmentAuditDto.fromJson(Map<String, Object?> json) =>
      _$ReaderPostAssessmentAuditDtoFromJson(json);

  final ReaderPostAssessmentAuditConfigurationDto configuration;
  final String endedAt;
  final String interestId;
  final String observedAt;
  final List<ReaderPostAssessmentAuditProviderDto> providers;
  final String startedAt;
  final ReaderPostAssessmentAuditCountsDto total;

  Map<String, Object?> toJson() => _$ReaderPostAssessmentAuditDtoToJson(this);
}
