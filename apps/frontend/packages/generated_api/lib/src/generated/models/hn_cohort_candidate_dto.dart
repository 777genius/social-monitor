// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

part 'hn_cohort_candidate_dto.g.dart';

@JsonSerializable()
class HnCohortCandidateDto {
  const HnCohortCandidateDto({
    required this.externalId,
    required this.observedExternalUrl,
    required this.publishedAt,
  });

  factory HnCohortCandidateDto.fromJson(Map<String, Object?> json) =>
      _$HnCohortCandidateDtoFromJson(json);

  final String externalId;
  final String? observedExternalUrl;
  final DateTime publishedAt;

  Map<String, Object?> toJson() => _$HnCohortCandidateDtoToJson(this);
}
