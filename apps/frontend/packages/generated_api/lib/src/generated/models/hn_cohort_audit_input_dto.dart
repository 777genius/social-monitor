// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'hn_cohort_candidate_dto.dart';

part 'hn_cohort_audit_input_dto.g.dart';

@JsonSerializable()
class HnCohortAuditInputDto {
  const HnCohortAuditInputDto({
    required this.candidates,
    required this.endedAt,
    required this.expectedBindingConfigSha256,
    required this.interestId,
    required this.scanPolicyId,
    required this.sourceBindingId,
    required this.startedAt,
  });

  factory HnCohortAuditInputDto.fromJson(Map<String, Object?> json) =>
      _$HnCohortAuditInputDtoFromJson(json);

  final List<HnCohortCandidateDto> candidates;
  final DateTime endedAt;

  /// SHA256 of exact PostgreSQL config::text UTF8 bytes (postgres-jsonb-text.v1), not arbitrary legacy packet config bytes.
  final String expectedBindingConfigSha256;
  final String interestId;
  final String scanPolicyId;
  final String sourceBindingId;
  final DateTime startedAt;

  Map<String, Object?> toJson() => _$HnCohortAuditInputDtoToJson(this);
}
