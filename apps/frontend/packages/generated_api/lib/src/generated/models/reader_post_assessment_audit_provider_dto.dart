// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

part 'reader_post_assessment_audit_provider_dto.g.dart';

@JsonSerializable()
class ReaderPostAssessmentAuditProviderDto {
  const ReaderPostAssessmentAuditProviderDto({
    required this.backlogCount,
    required this.denominator,
    required this.oldestBacklogAgeMs,
    required this.providerKey,
    required this.reasons,
  });

  factory ReaderPostAssessmentAuditProviderDto.fromJson(
    Map<String, Object?> json,
  ) => _$ReaderPostAssessmentAuditProviderDtoFromJson(json);

  /// Current-input pending/running/retryable work, unexpired or actively pinned, in this selected visible window only. Separate from the reason partition: expired pinned work may count here with reason expired.
  final num backlogCount;

  /// Visible, safe, deduplicated collected posts in this exact selected window; not upstream coverage.
  final num denominator;

  /// Age since creation of oldest eligible backlog row; null when none. Not a global worker-health signal.
  final num? oldestBacklogAgeMs;
  final String providerKey;

  /// Closed partition: valid, unsupported_kind, incomplete_source, invalid_input, empty_input, configuration_invalid, missing, stale_identity, input_mismatch, expired, pending, running, retryable_failed, permanent_failed, invalid_result, ambiguous, unknown_state. Counts sum to denominator. Valid wins; otherwise no current identity, input mismatch, expiry, mixed states, then current state are considered in order.
  final Map<String, int> reasons;

  Map<String, Object?> toJson() =>
      _$ReaderPostAssessmentAuditProviderDtoToJson(this);
}
