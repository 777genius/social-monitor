// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'hn_cohort_binding_observation_dto.dart';
import 'hn_cohort_coverage_dto.dart';

part 'hn_cohort_audit_dto.g.dart';

@JsonSerializable()
class HnCohortAuditDto {
  const HnCohortAuditDto({
    required this.binding,
    required this.candidateCount,
    required this.coverage,
    required this.endedAt,
    required this.interestId,
    required this.observedAt,
    required this.overlaps,
    required this.partition,
    required this.scanPolicyId,
    required this.sourceBindingId,
    required this.startedAt,
  });

  factory HnCohortAuditDto.fromJson(Map<String, Object?> json) =>
      _$HnCohortAuditDtoFromJson(json);

  final HnCohortBindingObservationDto binding;
  final num candidateCount;
  final HnCohortCoverageDto coverage;
  final DateTime endedAt;
  final String interestId;
  final DateTime observedAt;

  /// Overlapping observational counters; not a partition and never insertion eligibility.
  final Map<String, int> overlaps;

  /// Mutually exclusive primary states, summing to candidateCount. Unknown includes unobservable cross-workspace key absence.
  final Map<String, int> partition;
  final String scanPolicyId;
  final String sourceBindingId;
  final DateTime startedAt;

  Map<String, Object?> toJson() => _$HnCohortAuditDtoToJson(this);
}
