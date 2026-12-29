// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

part 'reader_post_assessment_audit_configuration_dto.g.dart';

@JsonSerializable()
class ReaderPostAssessmentAuditConfigurationDto {
  const ReaderPostAssessmentAuditConfigurationDto({
    required this.inputBuilderVersion,
    required this.modelConfigVersion,
    required this.provider,
    required this.requestedModel,
    required this.resultSchemaVersion,
    required this.rubricSha256,
    required this.rubricVersion,
  });

  factory ReaderPostAssessmentAuditConfigurationDto.fromJson(
    Map<String, Object?> json,
  ) => _$ReaderPostAssessmentAuditConfigurationDtoFromJson(json);

  final String inputBuilderVersion;
  final String modelConfigVersion;

  /// Configured scoring provider; not an attestation of each historical provider call.
  final String provider;
  final String requestedModel;

  /// Actual result validator schema; invalid or oversized saved results are unavailable, never valid.
  final String resultSchemaVersion;
  final String rubricSha256;
  final String rubricVersion;

  Map<String, Object?> toJson() =>
      _$ReaderPostAssessmentAuditConfigurationDtoToJson(this);
}
