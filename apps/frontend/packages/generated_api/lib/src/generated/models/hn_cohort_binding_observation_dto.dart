// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'hn_cohort_binding_observation_dto_config_digest_encoding_config_digest_encoding.dart';
import 'hn_cohort_binding_observation_dto_state_state.dart';

part 'hn_cohort_binding_observation_dto.g.dart';

@JsonSerializable()
class HnCohortBindingObservationDto {
  const HnCohortBindingObservationDto({
    required this.configDigestEncoding,
    required this.configSha256,
    required this.matchesExpectedConfig,
    required this.state,
  });

  factory HnCohortBindingObservationDto.fromJson(Map<String, Object?> json) =>
      _$HnCohortBindingObservationDtoFromJson(json);

  final HnCohortBindingObservationDtoConfigDigestEncodingConfigDigestEncoding
  configDigestEncoding;
  final String? configSha256;
  final bool? matchesExpectedConfig;
  final HnCohortBindingObservationDtoStateState state;

  Map<String, Object?> toJson() => _$HnCohortBindingObservationDtoToJson(this);
}
